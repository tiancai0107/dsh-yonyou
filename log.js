/**
 * dsh-yonyou error log — a bounded, rolling JSONL log for failures that would
 * otherwise vanish into the host console.
 *
 * One record per line:
 *   {"at":"2026-12-07T09:40:00.000Z","scope":"openapi.token",
 *    "message":"获取 BIP access_token 失败：HTTP 200 code=500 签名不正确",
 *    "error":{"name":"Error","message":"…","code":"…","stack":"…"},
 *    "context":{"workspace":"e:/…","httpStatus":200,"code":"500"}}
 *
 * Stored at <dataDir>/errors.log (mode 0600). When a record would push the file
 * past `maxBytes`, it is rotated to errors.log.1, older generations shift to
 * .2/.3 and the oldest is deleted, so the log stays within
 * maxBytes * (keep + 1) — about 4 MB with the defaults.
 *
 * Secrets never reach the file: keys that look like app_secret/access_token/
 * password/authorization/signature are replaced with "[redacted]", secret-looking
 * key/value payloads copied from JSON bodies or query strings keep only the key,
 * token-like query parameters and Bearer/JWT values are masked, strings are
 * truncated, arrays capped and nesting depth limited.
 *
 * Logging must never throw: a broken or read-only data directory degrades to a
 * no-op instead of taking the plugin down.
 *
 * @module dsh-yonyou/log
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ERROR_LOG_FILE = 'errors.log'
const DEFAULT_MAX_BYTES = 1024 * 1024
const DEFAULT_KEEP = 3
const DEFAULT_THROTTLE_MS = 5000
const MAX_DEPTH = 4
const MAX_ARRAY = 15
const MAX_KEYS = 30
const MAX_TEXT = 500
const MAX_STACK = 6000

const SECRET_KEY = /(?:secret|passw|token|authoriz|cookie|jwt|signature|api[-_]?key|app[-_]?key|access[-_]?key|private[-_]?key|credential)/i
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const QUERY_SECRET = /([?&](?:access_token|accessToken|token|signature|appSecret|app_secret|secret|api_key|appKey)=)[^&\s"']*/gi
// Key/value payloads copied from JSON bodies and query strings keep the key but
// never the value: "appSecret":"…", appSecret=…, access_token=…, password: ….
const KEY_VALUE_SECRET =
  /((?:^|[\s?&,{"'])(?:app[-_]?(?:secret|key)|access[-_]?(?:token|key(?:[-_]?id)?)|refresh[-_]?token|password|passwd|secret|signature|authorization|credential)[\s"']*[:=]\s*)(("[^"]*")|('[^']*')|[^"'&\s,}]+)/gi
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

function scrubText(value, limit = MAX_TEXT) {
  const text = String(value)
    .replace(BEARER, 'Bearer [redacted]')
    .replace(KEY_VALUE_SECRET, (_, prefix, secret) => {
      const quote = secret[0] === '"' || secret[0] === "'" ? secret[0] : ''
      return prefix + quote + '[redacted]' + quote
    })
    .replace(QUERY_SECRET, '$1[redacted]')
    .replace(JWT, '[redacted-jwt]')
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function errorBody(error, depth = 0) {
  if (!(error instanceof Error)) return { name: 'Error', message: scrubText(error) }
  const body = { name: error.name || 'Error', message: scrubText(error.message) }
  if (error.code !== undefined) body.code = scrubText(error.code, 80)
  if (error.errno !== undefined) body.errno = scrubText(error.errno, 80)
  if (error.cause !== undefined) {
    if (depth >= MAX_DEPTH) body.cause = '[depth-limit]'
    else if (error.cause instanceof Error) body.cause = errorBody(error.cause, depth + 1)
    else body.cause = bounded(error.cause, 1, new WeakSet())
  }
  if (typeof error.stack === 'string' && error.stack) {
    body.stack = scrubText(error.stack.split('\n').slice(0, 14).join('\n'), MAX_STACK)
  }
  return body
}

function bounded(value, depth = 0, seen) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return scrubText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint' || typeof value === 'symbol') return String(value)
  if (typeof value === 'function') return '[function]'
  if (value instanceof Error) return errorBody(value)
  if (depth >= MAX_DEPTH) return '[depth-limit]'
  seen ||= new WeakSet()
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => bounded(item, depth + 1, seen))
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const out = {}
    let count = 0
    for (const [key, item] of Object.entries(value)) {
      if (count >= MAX_KEYS) {
        out['…'] = '[truncated]'
        break
      }
      count += 1
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : bounded(item, depth + 1, seen)
    }
    return out
  }
  return scrubText(value)
}

function boundContext(context) {
  if (context === undefined || context === null) return undefined
  if (context instanceof Error) return errorBody(context)
  if (typeof context !== 'object') return scrubText(context)
  return bounded(context, 0, new WeakSet())
}

/**
 * Create the error recorder for one plugin data directory.
 *
 * @param {{ dataDir?: string, log?: (message: string) => void, fileName?: string,
 *           maxBytes?: number, keep?: number, throttleMs?: number }} options
 *   `throttleMs` collapses identical (scope, message) records within the window
 *   so a per-request failure cannot flood the file; 0 disables throttling.
 * @returns {(scope: string, error: Error | string, context?: Record<string, unknown>) => void}
 *   The returned function also carries `file` (absolute log path) and `describe()`.
 */
export function createErrorLog(options = {}) {
  const dataDir = options.dataDir || path.join(os.homedir(), '.dsh', 'yonyou')
  const fileName = options.fileName || ERROR_LOG_FILE
  const file = path.join(dataDir, fileName)
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES
  const keepCount = Number.isInteger(options.keep) && options.keep >= 0 ? options.keep : DEFAULT_KEEP
  const throttleMs = Number.isFinite(options.throttleMs) ? Number(options.throttleMs) : DEFAULT_THROTTLE_MS
  const mirror = typeof options.log === 'function' ? options.log : undefined
  const recent = new Map()
  let writes = 0

  function rotate(incomingBytes) {
    let current = 0
    try {
      current = fs.statSync(file).size
    } catch {
      return
    }
    if (current + incomingBytes <= maxBytes) return
    if (keepCount === 0) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* ignore */
      }
      return
    }
    try {
      fs.rmSync(file + '.' + keepCount, { force: true })
    } catch {
      /* ignore */
    }
    for (let index = keepCount - 1; index >= 1; index -= 1) {
      try {
        fs.renameSync(file + '.' + index, file + '.' + (index + 1))
      } catch {
        /* missing generation */
      }
    }
    try {
      fs.renameSync(file, file + '.1')
    } catch {
      /* ignore */
    }
  }

  function record(scope, error, context) {
    try {
      const message = scrubText(error instanceof Error ? error.message : error, MAX_TEXT) || 'unknown error'
      const now = Date.now()
      if (throttleMs > 0) {
        // Same failure from the same workspace/status collapses; anything else
        // stays distinct so two broken workspaces are both visible.
        const contextKey =
          context && typeof context === 'object'
            ? String(context.workspace || '') + '|' + String(context.status || context.httpStatus || context.code || '')
            : ''
        const key = String(scope) + '\n' + message + '\n' + contextKey
        const last = recent.get(key)
        if (last !== undefined && now - last < throttleMs) return
        recent.set(key, now)
        writes += 1
        if (recent.size > 200 || writes % 64 === 0) {
          for (const [entry, at] of recent) if (now - at > throttleMs) recent.delete(entry)
        }
      }
      const body = { at: new Date(now).toISOString(), scope: String(scope || 'plugin'), message }
      if (error instanceof Error) body.error = errorBody(error)
      else if (error !== null && typeof error === 'object') body.error = bounded(error, 0, new WeakSet())
      const safeContext = boundContext(context)
      if (safeContext && typeof safeContext === 'object' && Object.keys(safeContext).length > 0) body.context = safeContext
      const line = JSON.stringify(body) + '\n'
      try {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      } catch {
        /* already exists or not writable — append below will fail silently */
      }
      rotate(Buffer.byteLength(line))
      fs.appendFileSync(file, line, { mode: 0o600 })
      try {
        fs.chmodSync(file, 0o600)
      } catch {
        /* chmod is best-effort (Windows) */
      }
      if (mirror) mirror('[error] [' + body.scope + '] ' + message)
    } catch {
      /* error logging must never break the plugin */
    }
  }

  record.file = file
  record.describe = () => ({ file, maxBytes, keep: keepCount, throttleMs })
  return record
}
