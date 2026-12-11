/**
 * dsh-yonyou BIP OpenAPI — per-workspace credentials, HMAC token, and
 * authenticated calls.
 *
 * Mirrors the YonyouBridge "OpenAPI 凭证" feature and the auth used by Yonyou
 * OpenAPI skills (e.g. iuap-c-openapi-integration):
 *   - token: GET {origin}/iuap-api-auth/open-auth/selfAppAuth/getAccessToken
 *            ?appKey=..&timestamp=<ms>&signature=<urlencoded base64 hmac-sha256(appKey+timestamp, appSecret)>
 *   - business calls append `access_token=<token>` as a query parameter
 *
 * Credentials are **per workspace** and live in <dataDir>/openapi.json:
 *   { "workspaces": { "<normalized workspace>": { baseUrl, appKey, appSecret, tenantId } } }
 *
 * Access tokens are cached per workspace in <dataDir>/openapi-tokens.json (0600)
 * so the panel and the model tools report the same token state across gateway /
 * tool processes and plugin restarts. A cached token is dropped as soon as the
 * workspace credentials change or are reset.
 *
 * Skills do not need a token: the plugin takes care of that internally. They
 * only need baseUrl/appKey/appSecret, delivered through one workspace-level
 * contract file (`<workspace>/.dsh/yonyou/openapi.env`, 0600) plus the
 * `yonyou_openapi_credentials` model tool, so third-party skills never have to
 * guess a field name. A copy is also written into installed skill `.env` files
 * for backward compatibility.
 *
 * @module dsh-yonyou/openapi
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { readJson, writeJson } from './shared.js'

const TOKEN_PATH = '/iuap-api-auth/open-auth/selfAppAuth/getAccessToken'
const SUCCESS_CODES = new Set(['00000', '000000', '200', '0'])
const TOKEN_SKEW_MS = 120 * 1000
const FALLBACK_TTL_MS = 3500 * 1000
const ENV_MARKER = '# managed by dsh-yonyou openapi credentials'
const LEGACY_ENV_KEYS = ['API_BASE_URL', 'API_APP_KEY', 'API_APP_SECRET', 'YONBIP_TENANT_ID', 'ERP_BASE_URL', 'ERP_APP_KEY', 'ERP_APP_SECRET']

/** The single workspace-level contract every skill can rely on. */
const WORKSPACE_ENV_DIR = path.join('.dsh', 'yonyou')
const WORKSPACE_ENV_NAME = 'openapi.env'
const WORKSPACE_ENV_RELATIVE = '.dsh/yonyou/openapi.env'
const WORKSPACE_ENV_VARS = {
  baseUrl: 'YONYOU_OPENAPI_BASE_URL',
  appKey: 'YONYOU_OPENAPI_APP_KEY',
  appSecret: 'YONYOU_OPENAPI_APP_SECRET',
  tenantId: 'YONYOU_OPENAPI_TENANT_ID',
}

function originOf(url) {
  try {
    const parsed = new URL(url)
    return parsed.origin
  } catch {
    return undefined
  }
}

function normalizeWorkspace(workspace) {
  const normalized = String(workspace || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function emptyConfig() {
  return { baseUrl: '', appKey: '', appSecret: '', tenantId: '' }
}

/**
 * Best-effort owner-only mode for a file that carries a secret.
 */
function restrict(file) {
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    /* Windows/filesystems without POSIX modes rely on the write mode */
  }
}

/**
 * Base64(HMAC-SHA256(key = appSecret, message = joined sorted params)).
 *
 * Returns the raw digest: the caller URL-encodes it exactly once when building
 * the query string. Encoding here as well made the BIP gateway reject the
 * request with `code=500 签名不正确` (the '%' of base64 arrived as '%25').
 */
export function signTokenParams(params, appSecret) {
  const joined = Object.keys(params)
    .sort()
    .map((key) => key + params[key])
    .join('')
  return crypto.createHmac('sha256', appSecret).update(joined, 'utf8').digest('base64')
}

export function createOpenApi({ dataDir, log = () => {}, errorLog = () => {} }) {
  const configPath = path.join(dataDir, 'openapi.json')
  const tokenCache = new Map()
  const tokenPath = path.join(dataDir, 'openapi-tokens.json')

  /** Backup path created once per instance after the credential file went corrupt. */
  let corruptBackup = ''

  /** Record a failure and return the Error, so call sites read `throw fail(...)`. */
  function fail(scope, message, context) {
    const error = new Error(message)
    errorLog(scope, error, context)
    return error
  }

  // 1.1.x exported credentials to the whole host process; drop those keys so a
  // per-workspace configuration can never leak into another workspace.
  for (const key of LEGACY_ENV_KEYS) {
    try {
      delete process.env[key]
    } catch {
      /* ignore */
    }
  }

  /**
   * Read the per-workspace credential store.
   *
   * A missing file is simply an empty store. A file that exists but does not
   * parse is not treated as empty: writing an empty store back would silently
   * drop every other workspace's credentials. It is copied to
   * `<file>.corrupt-<timestamp>` once per instance, then thrown, so saveConfig()
   * and reset() abort with an actionable message instead of overwriting them.
   */
  function readAll() {
    let text
    try {
      text = fs.readFileSync(configPath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { workspaces: {} }
      throw fail('openapi.config', '读取 BIP OpenAPI 凭证文件失败：' + configPath + '（' + (error && error.message ? error.message : String(error)) + '）', { action: 'read', file: configPath })
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      if (!corruptBackup) {
        const backup = configPath + '.corrupt-' + Date.now()
        try {
          fs.copyFileSync(configPath, backup)
          restrict(backup)
          corruptBackup = backup
        } catch (copyError) {
          errorLog('openapi.config', copyError, { action: 'backup', file: configPath, backup })
        }
      }
      throw fail('openapi.config', 'BIP OpenAPI 凭证文件已损坏，无法解析：' + configPath + (corruptBackup ? '（已备份为 ' + corruptBackup + '）' : '') + '。请修复或删除该文件后重新配置；为避免覆盖其它工作区凭证，本次操作已中止', { action: 'parse', file: configPath, backup: corruptBackup || undefined })
    }
    corruptBackup = ''
    if (!data || typeof data !== 'object') return { workspaces: {} }
    if (data.workspaces && typeof data.workspaces === 'object') return { workspaces: data.workspaces }
    // Legacy single-config file: keep it under a reserved key, never used as a
    // fallback, so users re-enter credentials per workspace.
    if (data.baseUrl) return { workspaces: { __legacy__: { baseUrl: data.baseUrl, appKey: data.appKey || '', appSecret: data.appSecret || '', tenantId: data.tenantId || '' } } }
    return { workspaces: {} }
  }

  function writeAll(data) {
    writeJson(configPath, { workspaces: data.workspaces })
  }

  function readTokens() {
    const data = readJson(tokenPath)
    if (!data || typeof data !== 'object' || !data.workspaces || typeof data.workspaces !== 'object') return { workspaces: {} }
    return { workspaces: data.workspaces }
  }

  function writeTokens(data) {
    writeJson(tokenPath, { workspaces: data.workspaces })
  }

  /** Return the still-valid token record for a workspace, hydrating memory from disk. */
  function tokenFor(key, fingerprint) {
    if (!key) return undefined
    const memory = tokenCache.get(key)
    if (memory && memory.token && memory.expiresAt > Date.now()) {
      if (!fingerprint || memory.fingerprint === fingerprint) return memory
      tokenCache.delete(key)
    }
    const entry = readTokens().workspaces[key]
    if (!entry || typeof entry !== 'object') return undefined
    const token = typeof entry.token === 'string' ? entry.token : ''
    const expiresAt = Number(entry.expiresAt) || 0
    if (!token || expiresAt <= Date.now()) return undefined
    if (entry.fingerprint && fingerprint && entry.fingerprint !== fingerprint) {
      forgetToken(key)
      return undefined
    }
    const record = { token, expiresAt, fingerprint: entry.fingerprint || undefined }
    tokenCache.set(key, record)
    return record
  }

  function storeToken(key, token, expiresAt, fingerprint) {
    const record = { token: String(token), expiresAt: Number(expiresAt), fingerprint }
    tokenCache.set(key, record)
    try {
      const data = readTokens()
      data.workspaces[key] = record
      const now = Date.now()
      for (const [name, entry] of Object.entries(data.workspaces)) {
        if (!entry || Number(entry.expiresAt) <= now) delete data.workspaces[name]
      }
      writeTokens(data)
    } catch (error) {
      errorLog('openapi.token', error, { action: 'persist', file: tokenPath, workspace: key })
    }
  }

  function forgetToken(key) {
    tokenCache.delete(key)
    try {
      const data = readTokens()
      if (data.workspaces[key]) {
        delete data.workspaces[key]
        writeTokens(data)
      }
    } catch (error) {
      errorLog('openapi.token', error, { action: 'forget', file: tokenPath, workspace: key })
    }
  }

  function configFor(workspace) {
    const key = normalizeWorkspace(workspace)
    if (!key) return emptyConfig()
    const data = readAll()
    const entry = data.workspaces[key]
    if (!entry || typeof entry !== 'object') return emptyConfig()
    return {
      baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : '',
      appKey: typeof entry.appKey === 'string' ? entry.appKey : '',
      appSecret: typeof entry.appSecret === 'string' ? entry.appSecret : '',
      tenantId: typeof entry.tenantId === 'string' ? entry.tenantId : '',
    }
  }

  function isConfigured(config = emptyConfig()) {
    return Boolean(config.baseUrl && config.appKey && config.appSecret)
  }

  /** Tokens are bound to the exact credentials they were fetched with. */
  function configFingerprint(config = emptyConfig()) {
    return crypto.createHash('sha256').update([config.baseUrl, config.appKey, config.appSecret].join('\n'), 'utf8').digest('hex')
  }

  function skillEnvBody(config) {
    const lines = [ENV_MARKER]
    lines.push('API_BASE_URL=' + config.baseUrl)
    lines.push('API_APP_KEY=' + config.appKey)
    lines.push('API_APP_SECRET=' + config.appSecret)
    if (config.tenantId) lines.push('YONBIP_TENANT_ID=' + config.tenantId)
    return lines.join('\n') + '\n'
  }

  function workspaceEnvPath(workspace) {
    const root = String(workspace || '').trim().replace(/[\\/]+$/, '')
    if (!root || !path.isAbsolute(root)) return ''
    return path.join(root, WORKSPACE_ENV_DIR, WORKSPACE_ENV_NAME)
  }

  /**
   * Write the workspace-level contract file. It is the one place a skill (or
   * the agent through `yonyou_openapi_credentials`) can read the three values
   * without caring about any skill author's naming. Never written when the
   * workspace has no usable credentials.
   */
  function writeWorkspaceEnv(workspace) {
    const file = workspaceEnvPath(workspace)
    if (!file) return ''
    const config = configFor(workspace)
    if (!isConfigured(config)) return ''
    try {
      const lines = [
        ENV_MARKER,
        '# 工作区级 BIP OpenAPI 接入约定，由「用友交付 → 集成」维护；含 appSecret，请勿提交到版本库。',
        '# 用法：set -a; source ' + WORKSPACE_ENV_RELATIVE + '; set +a',
        WORKSPACE_ENV_VARS.baseUrl + '=' + config.baseUrl,
        WORKSPACE_ENV_VARS.appKey + '=' + config.appKey,
        WORKSPACE_ENV_VARS.appSecret + '=' + config.appSecret,
      ]
      if (config.tenantId) lines.push(WORKSPACE_ENV_VARS.tenantId + '=' + config.tenantId)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
      restrict(file)
      return file
    } catch (error) {
      errorLog('openapi.env', error, { action: 'workspace', workspace: normalizeWorkspace(workspace), file })
      return ''
    }
  }

  function removeWorkspaceEnv(workspace) {
    const file = workspaceEnvPath(workspace)
    if (!file) return
    try {
      fs.rmSync(file, { force: true })
    } catch (error) {
      errorLog('openapi.env', error, { action: 'remove', workspace: normalizeWorkspace(workspace), file })
    }
  }

  /**
   * Refresh the workspace contract for every configured workspace. Called once
   * on activation so workspaces configured before this contract file existed
   * (and any project that lost the file) are upgraded without waiting for the
   * user to press save/sync again.
   */
  function ensureWorkspaceEnvs() {
    let written = 0
    try {
      for (const key of Object.keys(readAll().workspaces || {})) {
        // The legacy single-config key (`__legacy__`) is not a workspace path;
        // path.join() would otherwise create that directory under the process CWD.
        if (!path.isAbsolute(key)) continue
        if (writeWorkspaceEnv(key)) written += 1
      }
    } catch (error) {
      errorLog('openapi.env', error, { action: 'ensure-all' })
    }
    return written
  }

  /**
   * Write the managed .env into this workspace's installed skills that look
   * like BIP/OpenAPI skills (they ship config.yaml or scripts/). Existing user
   * .env files are only replaced with force=true, and are backed up first.
   * Kept for backward compatibility; new skills should read the workspace
   * contract written by writeWorkspaceEnv().
   */
  function syncSkillEnvs({ workspace, force = false } = {}) {
    const key = normalizeWorkspace(workspace)
    if (!key) return 0
    const config = configFor(workspace)
    if (!isConfigured(config)) return 0
    writeWorkspaceEnv(workspace)
    const body = skillEnvBody(config)
    let written = 0
    // readJson() already treats a missing/corrupt ledger as empty, so it cannot
    // throw here; the old try/catch around it was unreachable.
    const ledger = readJson(path.join(dataDir, 'skills.json'))
    const record = (ledger && ledger.workspaces ? ledger.workspaces : {})[key]
    if (!record || !Array.isArray(record.skills)) return 0
    const root = record.workspace || workspace
    for (const name of record.skills) {
      const dir = path.join(root, '.dsh', 'skills', name)
      try {
        if (!fs.existsSync(dir)) continue
        const looksOpenApi = fs.existsSync(path.join(dir, 'config.yaml')) || fs.existsSync(path.join(dir, '.env.example')) || fs.existsSync(path.join(dir, 'scripts'))
        if (!looksOpenApi) continue
        const envPath = path.join(dir, '.env')
        if (fs.existsSync(envPath)) {
          const current = fs.readFileSync(envPath, 'utf8')
          if (!current.includes(ENV_MARKER)) {
            if (!force) continue
            const backup = envPath + '.dsh-backup'
            if (!fs.existsSync(backup)) {
              fs.writeFileSync(backup, current, { mode: 0o600 })
              restrict(backup)
            }
          }
        }
        fs.writeFileSync(envPath, body, { mode: 0o600 })
        restrict(envPath)
        written += 1
      } catch (error) {
        log('openapi env sync skipped for ' + dir + ': ' + error.message)
        errorLog('openapi.env', error, { workspace: key, dir, force })
      }
    }
    return written
  }

  function saveConfig(workspace, patch = {}) {
    const key = normalizeWorkspace(workspace)
    if (!key) throw new Error('workspace required')
    const data = readAll()
    const current = configFor(workspace)
    const next = {
      baseUrl: typeof patch.baseUrl === 'string' ? patch.baseUrl.trim() : current.baseUrl,
      appKey: typeof patch.appKey === 'string' ? patch.appKey.trim() : current.appKey,
      tenantId: typeof patch.tenantId === 'string' ? patch.tenantId.trim() : current.tenantId,
      appSecret: patch.appSecret === undefined || patch.appSecret === '' ? current.appSecret : String(patch.appSecret),
    }
    data.workspaces[key] = next
    try {
      writeAll(data)
    } catch (error) {
      errorLog('openapi.config', error, { workspace: key, action: 'save', file: configPath })
      throw error
    }
    forgetToken(key)
    if (!isConfigured(next)) removeWorkspaceEnv(workspace)
    const written = syncSkillEnvs({ workspace })
    if (written > 0) log('openapi credentials written to ' + written + ' installed skill(s)')
    return status(workspace)
  }

  function reset(workspace) {
    const key = normalizeWorkspace(workspace)
    if (!key) throw new Error('workspace required')
    const data = readAll()
    delete data.workspaces[key]
    try {
      writeAll(data)
    } catch (error) {
      errorLog('openapi.config', error, { workspace: key, action: 'reset', file: configPath })
      throw error
    }
    forgetToken(key)
    removeWorkspaceEnv(workspace)
    return status(workspace)
  }

  function status(workspace) {
    const config = configFor(workspace)
    const key = normalizeWorkspace(workspace)
    const configured = isConfigured(config)
    const cached = configured ? tokenFor(key, configFingerprint(config)) : undefined
    const candidateEnvFile = workspaceEnvPath(workspace)
    let envFile = candidateEnvFile && fs.existsSync(candidateEnvFile) ? candidateEnvFile : ''
    // The prompt tells the model to `source "$envFile"`; a configured workspace
    // whose contract file was deleted must get it back instead of reporting null.
    if (!envFile && configured) envFile = writeWorkspaceEnv(workspace)
    return {
      workspace: workspace || null,
      configured,
      baseUrl: config.baseUrl,
      appKey: config.appKey,
      appKeySet: Boolean(config.appKey),
      appSecretSet: Boolean(config.appSecret),
      tenantId: config.tenantId,
      tokenPath: TOKEN_PATH,
      cached: Boolean(cached),
      expiresAt: cached ? new Date(cached.expiresAt).toISOString() : null,
      envFile: envFile || null,
      envFileRelative: envFile ? WORKSPACE_ENV_RELATIVE : null,
      envVars: configured ? { ...WORKSPACE_ENV_VARS } : null,
    }
  }

  async function fetchToken(workspace, { force = false } = {}) {
    const key = normalizeWorkspace(workspace)
    const config = configFor(workspace)
    if (!isConfigured(config)) throw new Error('当前工作区未配置 BIP OpenAPI 凭证（需要 base_url / app_key / app_secret）；请在「用友交付 → 集成」中填写')
    const cache = tokenFor(key, configFingerprint(config))
    if (!force && cache) return cache.token

    const origin = originOf(config.baseUrl)
    if (!origin) throw new Error('base_url 不是合法的 http(s) 地址：' + config.baseUrl)
    const params = { appKey: config.appKey, timestamp: String(Date.now()) }
    params.signature = signTokenParams(params, config.appSecret)
    const query = Object.keys(params)
      .map((name) => name + '=' + encodeURIComponent(params[name]))
      .join('&')
    const url = origin + TOKEN_PATH + '?' + query

    let response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Referer: config.baseUrl.replace(/\/+$/, '') + '/' },
        signal: AbortSignal.timeout(30000),
      })
    } catch (error) {
      const message = '无法连接 token 接口 ' + origin + TOKEN_PATH + '：' + (error && error.cause && error.cause.message ? error.cause.message : error.message)
      errorLog('openapi.token', new Error(message, { cause: error }), { workspace: key, origin, tokenPath: TOKEN_PATH, timeoutMs: 30000, force })
      throw new Error(message)
    }
    const text = await response.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw fail('openapi.token', 'Token 接口返回非 JSON（HTTP ' + response.status + '）：' + text.slice(0, 300), {
        workspace: key,
        origin,
        tokenPath: TOKEN_PATH,
        httpStatus: response.status,
        bodyPreview: text.slice(0, 300),
      })
    }
    const code = data && data.code !== undefined ? String(data.code) : undefined
    if (!response.ok || (code !== undefined && !SUCCESS_CODES.has(code))) {
      throw fail('openapi.token', '获取 BIP access_token 失败：HTTP ' + response.status + ' code=' + (code || '-') + ' ' + (data.message || data.msg || text.slice(0, 200)), {
        workspace: key,
        origin,
        tokenPath: TOKEN_PATH,
        httpStatus: response.status,
        code,
        bodyPreview: text.slice(0, 300),
        force,
      })
    }
    const inner = data && typeof data.data === 'object' && data.data ? data.data : {}
    const token = inner.access_token || inner.accessToken || data.access_token || data.accessToken
    if (!token) throw fail('openapi.token', 'Token 响应中没有 access_token：' + text.slice(0, 300), {
      workspace: key,
      origin,
      tokenPath: TOKEN_PATH,
      httpStatus: response.status,
      bodyPreview: text.slice(0, 300),
    })
    const expireRaw = inner.expire !== undefined ? inner.expire : inner.expires_in
    let expiresAt = Date.now() + FALLBACK_TTL_MS
    if (expireRaw !== undefined && expireRaw !== null) {
      const value = Number(expireRaw)
      if (Number.isFinite(value)) {
        if (value > 1e12) expiresAt = value
        else if (value > 1e10) expiresAt = value * 1000
        else expiresAt = Date.now() + value * 1000
      }
    }
    expiresAt = Math.max(Date.now(), expiresAt - TOKEN_SKEW_MS)
    storeToken(key, token, expiresAt, configFingerprint(config))
    return String(token)
  }

  function buildUrl(config, request) {
    const base = config.baseUrl.replace(/\/+$/, '')
    const pathname = String(request.path || '')
    if (!pathname.startsWith('/')) throw new Error('path 必须以 / 开头')
    if (/^https?:\/\//i.test(pathname)) throw new Error('path 不允许是完整 URL，请使用相对路径')
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(request.query || {})) {
      if (value === undefined || value === null) continue
      params.set(name, String(value))
    }
    const suffix = params.toString()
    return base + pathname + (suffix ? '?' + suffix : '')
  }

  async function call(workspace, request = {}) {
    const key = normalizeWorkspace(workspace)
    const config = configFor(workspace)
    if (!isConfigured(config)) throw new Error('当前工作区未配置 BIP OpenAPI 凭证：请在「用友交付 → 集成」填写 base_url / app_key / app_secret')
    const method = String(request.method || 'GET').toUpperCase()
    const pathname = String(request.path || '')
    const token = await fetchToken(workspace)
    const send = async (bearer) => {
      const query = { ...(request.query || {}), access_token: bearer }
      const url = buildUrl(config, { ...request, query })
      const headers = {
        Accept: 'application/json',
        'User-Agent': 'YonyouDesktop/2.0 (+wails)',
        ...(request.headers && typeof request.headers === 'object' ? request.headers : {}),
      }
      let body
      if (method !== 'GET' && method !== 'HEAD' && request.body !== undefined) {
        headers['Content-Type'] = 'application/json'
        body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body)
      }
      let response
      try {
        response = await fetch(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 120000),
        })
      } catch (error) {
        errorLog('openapi.call', error, {
          workspace: key,
          method,
          path: pathname,
          origin: originOf(config.baseUrl),
          timeoutMs: Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 120000,
        })
        throw error
      }
      const text = await response.text()
      return { status: response.status, ok: response.ok, text }
    }

    let result = await send(token)
    // Only a real 401/403 means the access_token is stale. A body that merely
    // looks like an auth failure (token/令牌/鉴权/未登录 plus expire/invalid/…)
    // is a classification hint for the log, never a replay trigger: business
    // endpoints quote those words in ordinary 4xx replies.
    const authRejected = result.status === 401 || result.status === 403
    const authHint = /token|令牌|鉴权|未登录/i.test(result.text.slice(0, 400)) && /(expire|invalid|无效|过期|失效)/i.test(result.text.slice(0, 400))
      ? 'expired-token'
      : 'rejected'
    const replayable = method === 'GET' || method === 'HEAD'
    if (authRejected) {
      try {
        const fresh = await fetchToken(workspace, { force: true })
        // Replaying a non-idempotent request would duplicate its side effects.
        if (replayable) result = await send(fresh)
        else log('openapi call rejected with HTTP ' + result.status + ' and was not replayed (' + method + '): ' + pathname)
      } catch (error) {
        log('token refresh retry failed: ' + error.message)
        errorLog('openapi.token', error, { workspace: key, retry: authHint, path: pathname })
      }
    } else if (authHint === 'expired-token') {
      log('openapi call returned an auth-looking body with HTTP ' + result.status + '; classified as ' + authHint + ', not replayed: ' + pathname)
    }
    if (result.status >= 500) {
      errorLog('openapi.call', new Error('BIP OpenAPI 返回 HTTP ' + result.status), {
        workspace: key,
        method,
        path: pathname,
        origin: originOf(config.baseUrl),
        httpStatus: result.status,
        bodyPreview: result.text.slice(0, 300),
      })
    }
    let json
    try {
      json = JSON.parse(result.text)
    } catch {
      json = undefined
    }
    // The structured branch is what the model tool forwards, so it needs the
    // same 20000-character cap as the text branch. Stringify only to measure:
    // normal responses stay structured instead of being double-encoded by the
    // caller, oversized ones become the truncated JSON text with '…' at the end.
    if (json !== undefined) {
      const serialized = JSON.stringify(json)
      if (serialized.length > 20000) json = serialized.slice(0, 20000) + '…'
    }
    return {
      ok: result.ok,
      status: result.status,
      json,
      text: result.text.length > 20000 ? result.text.slice(0, 20000) + '…' : result.text,
    }
  }

  return {
    configPath,
    tokenCachePath: tokenPath,
    configFor,
    isConfigured,
    saveConfig,
    reset,
    status,
    fetchToken,
    call,
    syncSkillEnvs,
    writeWorkspaceEnv,
    ensureWorkspaceEnvs,
    workspaceEnvRelative: WORKSPACE_ENV_RELATIVE,
    workspaceEnvVars: { ...WORKSPACE_ENV_VARS },
  }
}
