/**
 * dsh-yonyou auth — one Yonyou account session shared by the model relay and
 * the knowledge tools: device-link login, JWT storage, ed25519 device proof,
 * relay session tokens, and authenticated platform API helpers.
 *
 * @module dsh-yonyou/auth
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

import { readJson, writeJson } from './shared.js'

const DEFAULT_PLATFORM = 'https://aiimpl.yonyoucloud.com'

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** A login failure is always shown in Chinese, keeping the diagnostic detail. */
function loginFailureText(error) {
  const message = error && error.message ? error.message : String(error)
  return /[\u3400-\u9fff]/.test(message) ? message : '登录失败：' + message
}

function request(url, { method = 'GET', headers = {}, body, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const lib = u.protocol === 'http:' ? http : https
    // A response that is torn down mid-body (network drop, proxy reset) only
    // emits `aborted`/`error` on the IncomingMessage — without these handlers
    // the promise never settles and callers such as the login poll and
    // knowledge downloads hang forever.
    let settled = false
    const succeed = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method,
        headers,
        timeout,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', (error) => fail(error))
        res.on('aborted', () => fail(new Error('request aborted')))
        res.on('end', () =>
          succeed({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            setCookie: res.headers['set-cookie'] || [],
          }),
        )
      },
    )
    req.on('timeout', () => req.destroy(new Error('request timeout')))
    req.on('error', (error) => fail(error))
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function openBrowser(url) {
  // The URL is server-controlled, so never splice it into a shell command line.
  const platform = process.platform
  if (platform === 'win32') {
    // `start` treats its first argument as the window title; the empty title
    // keeps the URL as the item to open.
    execFile('cmd', ['/c', 'start', '', url], () => {})
  } else if (platform === 'darwin') {
    execFile('open', [url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}

export class YonyouSession {
  constructor(options = {}) {
    this.baseUrl = (options.platformBaseUrl || DEFAULT_PLATFORM).replace(/\/+$/, '')
    // Where this plugin's loopback gateway listens. index.js rewrites it once
    // the listener reports the port it actually bound (8735 may be occupied).
    this.gatewayUrl = options.gatewayUrl || 'http://127.0.0.1:8735'
    this.dataDir = options.dataDir || path.join(os.homedir(), '.dsh', 'yonyou')
    this.log = options.log || (() => {})
    this.autoLogin = options.autoLogin !== false
    this.loginPromise = undefined
    this.loginState = { status: 'idle', browserUrl: undefined, error: undefined }
    this.sessionTokenCache = undefined
    this.keyCache = undefined
    this.jwtCache = undefined
    ensureDir(this.dataDir)
  }

  keyPath() {
    return path.join(this.dataDir, 'key.json')
  }

  sessionPath() {
    return path.join(this.dataDir, 'session.json')
  }

  /** Keep a copy of an unreadable key.json; returns the backup path (undefined on failure). */
  backupCorruptKey() {
    const backup = this.keyPath() + '.corrupt-' + Date.now()
    try {
      fs.copyFileSync(this.keyPath(), backup)
      return backup
    } catch (error) {
      this.log('failed to back up corrupt key.json: ' + error.message)
      return undefined
    }
  }

  loadKey() {
    if (this.keyCache) return this.keyCache
    const keyPath = this.keyPath()
    let stored = readJson(keyPath)
    if (!stored && fs.existsSync(keyPath)) {
      // The file exists but is not usable JSON: preserve it for inspection, then
      // fall back to a fresh device key exactly like a first run.
      const backup = this.backupCorruptKey()
      this.log(
        'key.json is unreadable' +
          (backup ? '; backed up to ' + backup : ' and could not be backed up') +
          '; generating a new device proof key',
      )
    }
    if (!stored || !stored.privateKeyPkcs8 || !stored.publicKeySpki) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
      stored = {
        privateKeyPkcs8: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        publicKeySpki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        createdAt: new Date().toISOString(),
      }
      writeJson(keyPath, stored)
      this.log('generated ed25519 device proof key')
    }
    let privateKey
    try {
      privateKey = crypto.createPrivateKey({
        key: Buffer.from(stored.privateKeyPkcs8, 'base64'),
        format: 'der',
        type: 'pkcs8',
      })
    } catch (error) {
      // The key was present but its DER body is broken. Replacing it would
      // silently break the platform binding, so stop and ask the user instead.
      const backup = this.backupCorruptKey()
      throw new Error(
        '设备密钥 key.json 已损坏' +
          (backup ? '（原文件已备份为 ' + backup + '）' : '') +
          '，为避免覆盖平台已绑定的设备密钥，本次不会自动生成新密钥；请删除 ' +
          keyPath +
          ' 后重新登录绑定。原因：' +
          error.message,
      )
    }
    this.keyCache = { privateKey, publicKeySpki: stored.publicKeySpki }
    return this.keyCache
  }

  deviceId() {
    const stored = readJson(this.sessionPath()) || {}
    if (stored.deviceId) return stored.deviceId
    const deviceId = crypto.randomUUID()
    writeJson(this.sessionPath(), { ...stored, deviceId })
    return deviceId
  }

  saveJwt(jwt) {
    const stored = readJson(this.sessionPath()) || {}
    // A new JWT means a (possibly different) account: drop the relay session
    // token derived from the previous one instead of reusing it for 10 minutes.
    this.sessionTokenCache = undefined
    this.jwtCache = jwt
    writeJson(this.sessionPath(), {
      ...stored,
      deviceId: stored.deviceId || crypto.randomUUID(),
      jwt,
      updatedAt: new Date().toISOString(),
    })
  }

  loadJwt() {
    if (this.jwtCache) return this.jwtCache
    const env = process.env.YONYOU_JWT
    if (env && env.split('.').length === 3) {
      this.jwtCache = env
      return env
    }
    const stored = readJson(this.sessionPath())
    if (stored && typeof stored.jwt === 'string' && stored.jwt.split('.').length === 3) {
      this.jwtCache = stored.jwt
      return stored.jwt
    }
    return undefined
  }

  jwtExpired(jwt) {
    try {
      const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
      // Unknown/absent exp must count as expired: otherwise ensureJwt() would
      // hand an unusable token to the relay forever.
      return typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now() + 60000
    } catch {
      return true
    }
  }

  /** Device-link login: returns the JWT once the browser authorizes. */
  async login({ open = true } = {}) {
    if (this.loginPromise) return this.loginPromise
    this.loginPromise = (async () => {
      this.loginState = { status: 'starting' }
      const deviceId = this.deviceId()
      const body = Buffer.from(
        JSON.stringify({
          deviceId,
          deviceName: os.hostname(),
          os: process.platform,
          arch: process.arch,
          version: '1.0.0',
          publicKey: this.loadKey().publicKeySpki,
        }),
      )
      const res = await request(`${this.baseUrl}/api/desktop/auth/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
        body,
      })
      const start = JSON.parse(res.body.toString('utf8') || '{}')
      if (!start.pollUrl || !start.browserUrl) {
        this.loginState = { status: 'failed', error: '登录无法启动：auth/request 没有返回绑定地址' }
        throw new Error('登录无法启动：' + res.body.toString('utf8').slice(0, 300))
      }
      this.loginState = { status: 'pending', browserUrl: start.browserUrl, code: start.code }
      // The browser URL embeds the one-time link code: log its shape only.
      this.log('Yonyou login: browser authorization requested (' + start.browserUrl.length + ' chars)')
      if (open) openBrowser(start.browserUrl)
      const deadline = Date.now() + (Number(start.expiresIn) || 600) * 1000
      while (Date.now() < deadline) {
        const poll = await request(start.pollUrl, { headers: { Accept: 'application/json' } })
        let data = {}
        try {
          data = JSON.parse(poll.body.toString('utf8') || '{}')
        } catch {
          data = {}
        }
        const token =
          data.token || data.jwt || data.accessToken || data.data?.token || data.data?.jwt
        if (typeof token === 'string' && token.split('.').length === 3) {
          this.saveJwt(token)
          this.loginState = { status: 'approved' }
          this.log('Yonyou login approved')
          await this.checkDeviceBinding()
          return token
        }
        if (data.status && !['pending', 'PENDING'].includes(data.status)) {
          if (['approved', 'ok', 'success', 'APPROVED', 'OK'].includes(data.status)) {
            // The server may have set a session cookie instead of returning a token.
            const me = await request(`${this.baseUrl}/api/auth/me`, {
              headers: { Accept: 'application/json', Cookie: (poll.setCookie || []).map((c) => c.split(';')[0]).join('; ') },
            })
            try {
              const profile = JSON.parse(me.body.toString('utf8') || '{}')
              const t = profile.token || profile.jwt
              if (typeof t === 'string' && t.split('.').length === 3) {
                this.saveJwt(t)
                this.loginState = { status: 'approved' }
                return t
              }
            } catch {}
            this.loginState = { status: 'approved' }
            return undefined
          }
          this.loginState = { status: String(data.status), error: data.message }
          throw new Error('登录未通过：' + data.status + (data.message ? '：' + data.message : ''))
        }
        await sleep(2000)
      }
      this.loginState = { status: 'timeout' }
      throw new Error('登录超时，请重新运行 /login')
    })()
      .catch((error) => {
        // Any failed step (start request, polling, /api/auth/me) must leave a
        // terminal state: a loginState stuck on starting/pending blocks retries.
        const status = this.loginState && this.loginState.status
        if (status !== 'approved' && status !== 'approved-unbound') {
          const message = loginFailureText(error)
          this.loginState = { status: 'failed', error: message }
          throw new Error(message, { cause: error })
        }
        throw error
      })
      .finally(() => {
        this.loginPromise = undefined
      })
    return this.loginPromise
  }

  /** Warn when the platform did not bind this device key to the new session. */
  async checkDeviceBinding() {
    try {
      const token = await this.sessionToken(true)
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
      if (!claims.dpk) {
        this.loginState = {
          status: 'approved-unbound',
          message:
            'Signed in, but the platform issued a legacy relay token without the device proof key. ' +
            'Workbench-only models stay unavailable until this device key is bound; sign in once from the desktop client to bind it.',
        }
        this.log(this.loginState.message)
      } else {
        this.loginState = { status: 'approved' }
      }
    } catch (error) {
      this.log('device binding check failed: ' + error.message)
    }
  }

  async ensureJwt() {
    const jwt = this.loadJwt()
    if (jwt && !this.jwtExpired(jwt)) return jwt
    if (!this.autoLogin) throw new Error('Yonyou account is not signed in')
    return await this.login()
  }

  /** Relay session token bound to this device's ed25519 public key (10 min TTL). */
  async sessionToken(force = false) {
    const now = Date.now()
    if (!force && this.sessionTokenCache && this.sessionTokenCache.expiresAt > now + 60000) {
      return this.sessionTokenCache.token
    }
    const jwt = await this.ensureJwt()
    const { publicKeySpki } = this.loadKey()
    const body = Buffer.from(JSON.stringify({ publicKey: publicKeySpki }))
    const res = await request(`${this.baseUrl}/api/auth/relay/session-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        Accept: 'application/json',
        Authorization: 'Bearer ' + jwt,
        'User-Agent': 'YonyouDesktop/2.0 (+wails)',
        'X-Device-Id': this.deviceId(),
        'X-Requested-With': 'isAjax',
      },
      body,
    })
    const data = JSON.parse(res.body.toString('utf8') || '{}')
    if (res.status !== 200 || !data.token) {
      throw new Error('session-token failed: HTTP ' + res.status + ' ' + res.body.toString('utf8').slice(0, 200))
    }
    let expiresAt = now + (Number(data.expiresIn) || 600) * 1000
    try {
      const payload = JSON.parse(Buffer.from(data.token.split('.')[1], 'base64url').toString('utf8'))
      if (typeof payload.exp === 'number') expiresAt = payload.exp * 1000
    } catch {}
    this.sessionTokenCache = { token: data.token, expiresAt }
    return data.token
  }

  /** Workbench proof for one exact request path/token pair. */
  async signedHeaders(token, method, pathname, query, bodyLength) {
    const { privateKey } = this.loadKey()
    const timestamp = String(Date.now())
    const nonce = b64url(crypto.randomBytes(18))
    const digest = crypto.createHash('sha256').update(token).digest('hex')
    const canonical =
      'WB1\n' + method + '\n' + pathname + '\n' + (query || '') + '\n' + timestamp + '\n' + nonce + '\n' + digest
    const signature = crypto.sign(null, Buffer.from(canonical), privateKey).toString('base64')
    return {
      'X-Workbench-Nonce': nonce,
      'X-Workbench-Timestamp': timestamp,
      'X-Workbench-Signature': signature,
    }
  }

  async models() {
    const jwt = await this.ensureJwt()
    const res = await request(`${this.baseUrl}/api/auth/relay/active-models`, {
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + jwt },
    })
    if (res.status !== 200) throw new Error('models failed: HTTP ' + res.status)
    const data = JSON.parse(res.body.toString('utf8') || '[]')
    const list = Array.isArray(data) ? data : data.models || []
    return list
  }

  /**
   * Proxy one OpenAI chat-completions request to the Yonyou relay.
   * Returns the upstream IncomingMessage so the caller can pipe it.
   */
  async chatCompletions(bodyBuffer) {
    const path = '/v1/chat/completions'
    let token = await this.sessionToken()
    const send = async (bearer) =>
      new Promise((resolve, reject) => {
        this.signedHeaders(bearer, 'POST', path, '', bodyBuffer.length).then((proof) => {
          const u = new URL(this.baseUrl + path)
          // Follow the configured protocol: self-hosted platforms may be plain HTTP.
          const lib = u.protocol === 'http:' ? http : https
          const req = lib.request(
            {
              hostname: u.hostname,
              port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443),
              path: u.pathname + u.search,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': bodyBuffer.length,
                Authorization: 'Bearer ' + bearer,
                'Anthropic-Version': '2023-06-01',
                'User-Agent': 'yonyou-bridge-relaybroker',
                ...proof,
              },
            },
            resolve,
          )
          req.on('error', reject)
          req.write(bodyBuffer)
          req.end()
        }, reject)
      })

    let res = await send(token)
    if (res.statusCode === 401) {
      token = await this.sessionToken(true)
      res = await send(token)
    }
    return res
  }
  /** Headers for one authenticated platform call; throws when signed out. */
  authHeaders(extra = {}) {
    const jwt = this.loadJwt()
    if (!jwt || this.jwtExpired(jwt)) {
      const error = new Error(
        'Yonyou account is not signed in or the session expired; open ' + this.gatewayUrl + '/login and finish the popup sign-in, then retry',
      )
      error.code = 'YONYOU_NOT_SIGNED_IN'
      throw error
    }
    return {
      Accept: 'application/json',
      Authorization: 'Bearer ' + jwt,
      'User-Agent': 'YonyouDesktop/2.0 (+wails)',
      'X-Device-Id': this.deviceId(),
      ...extra,
    }
  }

  /** GET/POST one platform JSON endpoint with the account JWT. */
  async apiJson(pathname, { method = 'GET', body } = {}) {
    const headers = this.authHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    const res = await request(this.baseUrl + pathname, { method, headers, body })
    if (res.status === 401) {
      const error = new Error('Yonyou session expired; sign in again via ' + this.gatewayUrl + '/login')
      error.code = 'YONYOU_NOT_SIGNED_IN'
      throw error
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error('Yonyou API ' + pathname + ' failed: HTTP ' + res.status + ' ' + res.body.toString('utf8').slice(0, 300))
    }
    const text = res.body.toString('utf8')
    return text ? JSON.parse(text) : undefined
  }

  /** Download one platform binary endpoint (knowledge runtime-pack). */
  async apiBuffer(pathname) {
    const res = await request(this.baseUrl + pathname, {
      headers: this.authHeaders({ Accept: 'application/octet-stream' }),
      timeout: 180000,
    })
    if (res.status === 401) {
      const error = new Error('Yonyou session expired; sign in again via ' + this.gatewayUrl + '/login')
      error.code = 'YONYOU_NOT_SIGNED_IN'
      throw error
    }
    if (res.status !== 200) {
      throw new Error('Yonyou download ' + pathname + ' failed: HTTP ' + res.status + ' ' + res.body.toString('utf8').slice(0, 200))
    }
    return res.body
  }

}

/**
 * Start the local OpenAI-compatible gateway.
 * @returns {{ server: import('node:http').Server, port: number, session: YonyouSession, close(): Promise<void> }}
 */