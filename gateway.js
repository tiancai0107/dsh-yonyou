/**
 * dsh-yonyou gateway — local OpenAI-compatible endpoint backed by the shared
 * Yonyou session (see auth.js).
 *
 * @module dsh-yonyou/gateway
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { YonyouSession } from './auth.js'
import { contextWindowOf } from './shared.js'

/** Default loopback port. The listener moves to the next free one when taken. */
export const DEFAULT_GATEWAY_PORT = 8735

function writeJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

/**
 * One Chinese-facing message for a gateway error. The plugin panel and the
 * conversation surface both display these strings, so internal English causes
 * are mapped here instead of leaking through verbatim.
 */
function errorText(error) {
  const code = error && error.code
  if (code === 'YONYOU_NOT_SIGNED_IN') return '登录状态已过期，请在「账号」页签重新登录后重试'
  const message = String((error && error.message) || error || '未知错误')
  if (/not signed in|session expired/i.test(message)) return '登录状态已过期，请在「账号」页签重新登录后重试'
  if (/request timeout/i.test(message)) return '请求超时，请稍后重试'
  if (/fetch failed|ECONNREFUSED|socket hang up|ENOTFOUND|EAI_AGAIN/i.test(message)) return '无法连接用友服务，请检查网络与登录状态后重试'
  const apiHttp = /Yonyou API .*HTTP (\d{3})/.exec(message)
  if (apiHttp) return '用友服务暂时不可用（HTTP ' + apiHttp[1] + '），请稍后重试'
  return message
}

/** An expired JWT means signed out for every UI and relay decision. */
function signedIn(session) {
  const jwt = session.loadJwt()
  return Boolean(jwt && !session.jwtExpired(jwt))
}

const MAX_BODY_BYTES = 64 * 1024 * 1024

/** Largest knowledge pack accepted, whether uploaded as base64 or read by path. */
const MAX_KNOWLEDGE_PACK_BYTES = 50 * 1024 * 1024

/** How long one platform model listing may block before the gateway gives up. */
const MODELS_TIMEOUT_MS = 5000

/**
 * Platform model catalog with a hard deadline. `session.models()` may start the
 * device-link login, which can take minutes, so every caller checks `signedIn`
 * first and this deadline only bounds the remaining relay round-trip.
 */
async function listModelsWithTimeout(session) {
  let timer
  try {
    return await Promise.race([
      session.models(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('model list timed out')), MODELS_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Parse one buffered request body; throws on malformed JSON. */
function readJsonBody(chunks) {
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/**
 * The DSH desktop renderer's origin. The app serves its window from a private
 * `dsh-app://` scheme, which no web page can claim, so an origin on it is the
 * app itself rather than a remote site.
 */
function isAppOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return false
  try {
    return new URL(origin).protocol === 'dsh-app:'
  } catch {
    return false
  }
}

/**
 * Only the DSH page may read responses: the desktop app's origin, the web UI's
 * exact origin (whatever host the user opened), or any loopback page. Remote
 * websites are refused.
 */
function originAllowed(req, uiOrigin) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  if (isAppOrigin(origin)) return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (uiOrigin) {
    try {
      if (new URL(uiOrigin).origin === parsed.origin) return true
    } catch {
      /* fall through to the loopback rule */
    }
  }
  return isLoopbackHostname(parsed.hostname)
}

function fetchSiteAllowed(req) {
  const site = req.headers['sec-fetch-site']
  if (typeof site !== 'string' || site.length === 0) return true
  return site === 'same-origin' || site === 'same-site' || site === 'none'
}

function hostAllowed(req, port) {
  const host = String(req.headers.host || '').toLowerCase()
  return host === '127.0.0.1:' + port || host === 'localhost:' + port || host === '[::1]:' + port
}

/**
 * Request gate: loopback Host, allowed Origin, browser fetch-site. State
 * changing endpoints stay reachable only from the local GUI; other web pages
 * receive 403 before any handler runs.
 */
function gate(req, res, { port, uiOrigin, logReject }) {
  if (!hostAllowed(req, port)) {
    logReject?.(req, 'forbidden host')
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('forbidden host')
    return false
  }
  if (!originAllowed(req, uiOrigin) || (!isAppOrigin(req.headers.origin) && !fetchSiteAllowed(req))) {
    logReject?.(req, 'forbidden origin')
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('forbidden origin')
    return false
  }
  return true
}

function allowCors(req, res, uiOrigin) {
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0 && originAllowed(req, uiOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With')
  res.setHeader('Access-Control-Allow-Private-Network', 'true')
  res.setHeader('Access-Control-Max-Age', '600')
}

/** How many consecutive ports to try before giving up on the loopback bind. */
const PORT_FALLBACK_ATTEMPTS = 20

/**
 * Bind the loopback listener, moving on to the next port when the preferred one
 * is already occupied. 8735 is only a default: without the fallback, a single
 * unrelated program on that port would take the whole plugin down.
 */
async function listenWithFallback(server, preferredPort) {
  const attempts = preferredPort === 0 ? 1 : PORT_FALLBACK_ATTEMPTS
  let lastError
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = preferredPort === 0 ? 0 : preferredPort + offset
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        server.once('error', onError)
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', onError)
          resolve()
        })
      })
      return
    } catch (error) {
      lastError = error
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  throw lastError
}

export async function startGateway(options = {}) {
  const session = options.session instanceof YonyouSession ? options.session : new YonyouSession(options)
  const knowledge = options.knowledge
  const settings = options.settings
  const workspaces = options.workspaces
  const diagSkills = options.diagSkills
  const skillMarket = options.skillMarket
  const memory = options.memory
  const openapi = options.openapi
  const billing = options.billing
  const uiOrigin = options.uiOrigin
  const log = options.log || (() => {})
  const errorLog = options.errorLog || (() => {})

  /**
   * Every JSON response goes through here. Server-side failures (5xx) are also
   * appended to the rolling error log with the request that produced them, so a
   * failure seen in the panel can be diagnosed later without reproducing it.
   */
  const json = (res, status, value) => {
    if (status >= 500) {
      const raw = value && typeof value === 'object' ? value.error : undefined
      const message = typeof raw === 'string' ? raw : raw && typeof raw.message === 'string' ? raw.message : 'HTTP ' + status
      const error = new Error(message)
      if (raw && typeof raw.code === 'string') error.code = raw.code
      const req = res.req
      errorLog('gateway.http', error, { status, method: req && req.method, url: req && req.url, type: raw && raw.type })
    }
    return writeJson(res, status, value)
  }
  const rejectLog = options.dataDir ? path.join(options.dataDir, 'gateway-rejects.log') : undefined
  const logReject = (req, reason) => {
    try {
      log('gateway rejected (' + reason + ') host=' + (req.headers.host || '-') + ' origin=' + (req.headers.origin || '-') + ' site=' + (req.headers['sec-fetch-site'] || '-'))
      if (!rejectLog) return
      try {
        if (fs.existsSync(rejectLog) && fs.statSync(rejectLog).size > 256 * 1024) fs.writeFileSync(rejectLog, '')
      } catch {
        /* ignore rotation failure */
      }
      fs.appendFileSync(rejectLog, JSON.stringify({ at: new Date().toISOString(), reason, host: req.headers.host || null, origin: req.headers.origin || null, site: req.headers['sec-fetch-site'] || null, url: req.url }) + '\n')
    } catch {
      /* diagnostics must never block the response */
    }
  }
  let boundPort = Number(options.port) || 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (!gate(req, res, { port: boundPort, uiOrigin, logReject })) return
    allowCors(req, res, uiOrigin)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    const chunks = []
    let received = 0
    req.on('data', (c) => {
      received += c.length
      if (received > MAX_BODY_BYTES) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'payload too large' }))
        }
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', async () => {
      try {
        if (url.pathname === '/api/diag/skills' && req.method === 'GET') {
          if (!diagSkills) return json(res, 503, { error: 'diag unavailable' })
          try {
            return json(res, 200, await diagSkills(url.searchParams.get('attempt') === '1'))
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/memory' && req.method === 'GET') {
          if (!memory) return json(res, 503, { error: 'memory unavailable' })
          const workspace = url.searchParams.get('workspace') || ''
          return json(res, 200, {
            workspace: workspace || null,
            user: memory.getUser(),
            project: workspace ? memory.getProject(workspace) : '',
          })
        }
        if (url.pathname === '/api/memory' && req.method === 'POST') {
          if (!memory) return json(res, 503, { error: 'memory unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          const content = typeof body.content === 'string' ? body.content : ''
          if (content.length > 20000) return json(res, 400, { error: '内容过长（上限 20000 字符）' })
          if (body.scope === 'user') memory.setUser(content)
          else if (body.scope === 'project') {
            if (!body.workspace) return json(res, 400, { error: 'workspace required' })
            memory.setProject(body.workspace, content)
          } else return json(res, 400, { error: 'scope must be user or project' })
          return json(res, 200, { saved: true, scope: body.scope })
        }
        if (url.pathname === '/api/openapi' && req.method === 'GET') {
          if (!openapi) return json(res, 503, { error: 'openapi unavailable' })
          return json(res, 200, openapi.status(url.searchParams.get('workspace') || ''))
        }
        if (url.pathname === '/api/openapi' && req.method === 'POST') {
          if (!openapi) return json(res, 503, { error: 'openapi unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          try {
            const workspace = body && body.workspace ? String(body.workspace) : ''
            if (!workspace) return json(res, 400, { error: 'workspace required' })
            if (body && body.reset === true) {
              return json(res, 200, { saved: true, status: openapi.reset(workspace) })
            }
            const status = openapi.saveConfig(workspace, body)
            return json(res, 200, { saved: true, status })
          } catch (error) {
            return json(res, 400, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/openapi/sync' && req.method === 'POST') {
          if (!openapi) return json(res, 503, { error: 'openapi unavailable' })
          let body = {}
          try {
            body = readJsonBody(chunks)
          } catch {
            body = {}
          }
          const workspace = body && body.workspace ? String(body.workspace) : ''
          if (!workspace) return json(res, 400, { error: 'workspace required' })
          try {
            return json(res, 200, { written: openapi.syncSkillEnvs({ workspace, force: true }), status: openapi.status(workspace) })
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/openapi/test' && req.method === 'POST') {
          if (!openapi) return json(res, 503, { error: 'openapi unavailable' })
          let body = {}
          try {
            body = readJsonBody(chunks)
          } catch {
            body = {}
          }
          const workspace = body && body.workspace ? String(body.workspace) : url.searchParams.get('workspace') || ''
          if (!workspace) return json(res, 400, { error: 'workspace required' })
          try {
            const token = await openapi.fetchToken(workspace, { force: true })
            const status = openapi.status(workspace)
            return json(res, 200, { ok: true, expiresAt: status.expiresAt, tokenLength: String(token).length, status })
          } catch (error) {
            return json(res, 502, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/billing' && req.method === 'GET') {
          if (!billing) return json(res, 503, { error: 'billing unavailable' })
          try {
            return json(res, 200, await billing.summary())
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/billing/send-code' && req.method === 'POST') {
          if (!billing) return json(res, 503, { error: 'billing unavailable' })
          try {
            return json(res, 200, await billing.sendCode())
          } catch (error) {
            return json(res, 502, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/billing/apply' && req.method === 'POST') {
          if (!billing) return json(res, 503, { error: 'billing unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          try {
            return json(res, 200, await billing.apply(body))
          } catch (error) {
            return json(res, 400, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/billing/cancel' && req.method === 'POST') {
          if (!billing) return json(res, 503, { error: 'billing unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          try {
            return json(res, 200, await billing.cancel(body.id))
          } catch (error) {
            return json(res, 400, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/billing/unblock' && req.method === 'POST') {
          if (!billing) return json(res, 503, { error: 'billing unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          try {
            return json(res, 200, await billing.requestUnblock(body.reason))
          } catch (error) {
            return json(res, 400, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/models' && req.method === 'GET') {
          // Never start a device-link login from a model listing: it can take
          // minutes and every model picker would spin while signed out.
          if (!signedIn(session)) return json(res, 401, { error: 'YONYOU_NOT_SIGNED_IN', signedIn: false })
          try {
            const models = await listModelsWithTimeout(session)
            return json(res, 200, {
              models: models
                .filter((m) => m && m.modelName && m.apiType !== 'embedding')
                .map((m) => ({ id: m.modelName, name: m.displayName || m.modelName })),
            })
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/memory/polish' && req.method === 'POST') {
          if (!memory) return json(res, 503, { error: 'memory unavailable' })
          if (!signedIn(session)) return json(res, 401, { error: 'YONYOU_NOT_SIGNED_IN', signedIn: false })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          const content = String(body.content || '').trim()
          if (!content) return json(res, 400, { error: '内容为空，无法修饰' })
          if (content.length > 20000) return json(res, 400, { error: '内容过长（上限 20000 字符）' })
          try {
            const models = await listModelsWithTimeout(session)
            const candidates = models.filter((m) => m && m.modelName && m.apiType !== 'embedding')
            const requested = body.model && candidates.some((m) => m.modelName === body.model) ? body.model : ''
            const chosen = requested ? candidates.find((m) => m.modelName === requested) : candidates.find((m) => /flash/i.test(m.modelName)) || candidates[0]
            if (!chosen) return json(res, 503, { error: '没有可用模型' })
            const payload = JSON.stringify({
              model: chosen.modelName,
              stream: false,
              max_tokens: 1200,
              messages: [
                {
                  role: 'system',
                  content:
                    '你是记忆整理助手。请在不改变事实、不新增信息的前提下，把用户提供的记忆文本改写得更清晰、精简、条目化；保留专有名词、数字、路径和代码；使用中文；只输出改写后的文本，不要解释。',
                },
                { role: 'user', content },
              ],
            })
            const upstream = await session.chatCompletions(Buffer.from(payload))
            const text = await new Promise((resolve, reject) => {
              const parts = []
              upstream.on('data', (chunk) => parts.push(chunk))
              upstream.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
              upstream.on('error', reject)
            })
            if (upstream.statusCode !== 200) {
              let message = '模型调用失败：HTTP ' + upstream.statusCode
              try {
                const parsed = JSON.parse(text)
                const upstreamMessage = parsed && parsed.error && parsed.error.message
                if (upstreamMessage) message = String(upstreamMessage)
              } catch {
                /* keep the HTTP status message */
              }
              return json(res, 502, { error: message.length > 300 ? message.slice(0, 297) + '…' : message })
            }
            let data
            try {
              data = JSON.parse(text)
            } catch {
              return json(res, 502, { error: '模型返回不是 JSON', detail: text.slice(0, 300) })
            }
            const polished = data && data.choices && data.choices[0] && data.choices[0].message ? String(data.choices[0].message.content || '').trim() : ''
            if (!polished) return json(res, 502, { error: '模型没有返回内容', detail: text.slice(0, 300) })
            return json(res, 200, { content: polished, model: chosen.modelName })
          } catch (error) {
            return json(res, 502, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/workspace/copy' && req.method === 'POST') {
          if (!knowledge) return json(res, 503, { error: 'knowledge unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          if (!body.from || !body.to) return json(res, 400, { error: 'from and to are required' })
          if (body.from === body.to) return json(res, 400, { error: '源和目标工作区相同' })
          const summary = { knowledge: null, skills: null }
          try {
            if (body.knowledge !== false) {
              const state = await knowledge.workspaceState(body.from)
              const binding = state && state.binding ? state.binding : null
              if (binding && Array.isArray(binding.bases) && binding.bases.length > 0) {
                summary.knowledge = await knowledge.bindData(body.to, binding.bases, { sync: false })
              }
              knowledge.setEnabled(body.to, binding ? binding.enabled !== false : true)
            }
            if (body.openapi !== false && openapi) {
              try {
                const source = openapi.configFor(body.from)
                const target = openapi.configFor(body.to)
                if (openapi.isConfigured(source) && !openapi.isConfigured(target)) {
                  openapi.saveConfig(body.to, source)
                  summary.openapi = true
                } else {
                  summary.openapi = false
                }
              } catch (error) {
                summary.openapi = 'error: ' + error.message
              }
            }
            if (body.skills !== false && skillMarket) {
              const source = await skillMarket.describe(body.from)
              const skills = Array.isArray(source.installed) ? source.installed : []
              summary.skills = skills.length > 0 ? await skillMarket.apply(body.to, skills) : { installed: [] }
            }
            return json(res, 200, summary)
          } catch (error) {
            return json(res, 500, { error: errorText(error), summary })
          }
        }
        if (url.pathname.startsWith('/api/skill-market')) {
          if (!skillMarket) return json(res, 503, { error: 'skill market unavailable' })
          try {
            if (url.pathname === '/api/skill-market/categories' && req.method === 'GET') {
              return json(res, 200, await skillMarket.categories())
            }
            if (url.pathname === '/api/skill-market' && req.method === 'GET') {
              const workspace = url.searchParams.get('workspace') || undefined
              const options = {
                page: Number(url.searchParams.get('page') || 0),
                size: Number(url.searchParams.get('size') || 50),
                categoryGroup: url.searchParams.get('categoryGroup') || '',
                category: url.searchParams.get('category') || '',
                keyword: url.searchParams.get('keyword') || '',
              }
              return json(res, 200, await skillMarket.describeMarket(workspace, options))
            }
            if (url.pathname === '/api/skill-market/item' && req.method === 'GET') {
              const id = url.searchParams.get('id')
              if (!id) return json(res, 400, { error: 'id required' })
              return json(res, 200, { item: await skillMarket.marketMeta(id) })
            }
            if (url.pathname === '/api/skill-market/download' && req.method === 'POST') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              if (!body.id) return json(res, 400, { error: 'id required' })
              const known = { name: body.name, description: body.description, icon: body.icon, version: body.version, folders: body.folders }
              return json(res, 200, await skillMarket.download(body.id, body.version || '', known))
            }
            return json(res, 404, { error: 'not found' })
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname.startsWith('/api/skills')) {
          if (!skillMarket) return json(res, 503, { error: 'skill market unavailable' })
          try {
            if (url.pathname === '/api/skills' && req.method === 'GET') {
              return json(res, 200, await skillMarket.describe(url.searchParams.get('workspace') || undefined))
            }
            if (url.pathname === '/api/skills/apply' && req.method === 'POST') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              if (!body.workspace) return json(res, 400, { error: 'workspace required' })
              const applied = await skillMarket.apply(body.workspace, body.skills || [], { removeUntracked: true })
              try {
                if (openapi) openapi.syncSkillEnvs({ workspace: body.workspace })
              } catch (error) {
                log('openapi env sync after skill install failed: ' + error.message)
                errorLog('openapi.env', error, { trigger: '/api/skills/apply', workspace: body.workspace })
              }
              return json(res, 200, applied)
            }
            if (url.pathname === '/api/skills/clear' && req.method === 'POST') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              if (!body.workspace) return json(res, 400, { error: 'workspace required' })
              return json(res, 200, await skillMarket.clear(body.workspace))
            }
            return json(res, 404, { error: 'not found' })
          } catch (error) {
            return json(res, 500, { error: errorText(error) })
          }
        }
        if (url.pathname === '/api/workspaces' && req.method === 'GET') {
          const known = workspaces && typeof workspaces.list === 'function' ? workspaces.list() : []
          const states = await Promise.all(
            known.map((entry) => (knowledge ? knowledge.workspaceState(entry.path) : Promise.resolve({ enabled: true }))),
          )
          return json(res, 200, {
            workspaces: known.map((entry, index) => {
              const state = states[index] || { enabled: true }
              return {
                id: entry.id,
                path: entry.path,
                title: entry.title || entry.path,
                sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds : [],
                enabled: state.enabled !== false,
                bound: Boolean(state.binding),
                bases: state.binding ? state.binding.bases : [],
              }
            }),
          })
        }
        if (url.pathname === '/api/workspace' && req.method === 'GET') {
          const pathParam = url.searchParams.get('path') || ''
          if (!knowledge) return json(res, 503, { error: 'knowledge unavailable' })
          return json(res, 200, await knowledge.workspaceState(pathParam))
        }
        if (url.pathname === '/api/workspace' && req.method === 'POST') {
          if (!knowledge) return json(res, 503, { error: 'knowledge unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          if (!body.path) return json(res, 400, { error: 'path required' })
          const entry = knowledge.setEnabled(body.path, body.enabled !== false)
          return json(res, 200, { workspace: body.path, enabled: entry.enabled !== false, binding: entry })
        }
        if (url.pathname === '/api/account' && req.method === 'GET') {
          const jwt = session.loadJwt()
          let user = null
          if (jwt) {
            try {
              const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
              user = { id: payload.sub, name: payload.name, exp: payload.exp }
            } catch {
              user = null
            }
          }
          return json(res, 200, {
            signedIn: signedIn(session),
            login: session.loginState,
            platform: session.baseUrl,
            user,
          })
        }
        if (url.pathname === '/api/login' && req.method === 'POST') {
          session.login({ open: true }).catch((error) => {
            log('login failed: ' + error.message)
            errorLog('auth.login', error, { trigger: '/api/login' })
          })
          return json(res, 200, { started: true, state: session.loginState })
        }
        if (url.pathname === '/api/settings' && req.method === 'GET') {
          if (!settings) return json(res, 503, { error: 'settings unavailable' })
          return json(res, 200, settings.get())
        }
        if (url.pathname === '/api/settings' && req.method === 'POST') {
          if (!settings) return json(res, 503, { error: 'settings unavailable' })
          let body
          try {
            body = readJsonBody(chunks)
          } catch {
            return json(res, 400, { error: 'invalid JSON' })
          }
          try {
            await settings.update(body)
          } catch (error) {
            log('settings update failed: ' + error.message)
            errorLog('settings.update', error, { trigger: '/api/settings', keys: Object.keys(body || {}) })
            return json(res, 500, { error: '保存全局配置失败：' + (error && error.message ? error.message : String(error)) })
          }
          return json(res, 200, { saved: true, note: '配置已保存：模型上下文长度立即生效，连接与知识库设置在插件重启后生效' })
        }
        if (url.pathname.startsWith('/api/knowledge/')) {
          if (!knowledge) return json(res, 503, { error: 'knowledge module unavailable' })
          const workspace = url.searchParams.get('workspace') || undefined
          try {
            if (req.method === 'GET' && url.pathname === '/api/knowledge/options') {
              return json(res, 200, await knowledge.optionsData(workspace))
            }
            if (req.method === 'GET' && url.pathname === '/api/knowledge/local') {
              return json(res, 200, { packs: knowledge.localPacks() })
            }
            if (req.method === 'POST' && url.pathname === '/api/knowledge/import-local') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              // Size-check before reading/decoding: an oversized upload must not
              // be materialized in memory just to be rejected afterwards.
              let buffer
              try {
                if (typeof body.dataBase64 === 'string' && body.dataBase64.length > 0) {
                  if (Buffer.byteLength(body.dataBase64, 'base64') > MAX_KNOWLEDGE_PACK_BYTES) {
                    return json(res, 413, { error: '知识包超过 50MB' })
                  }
                  buffer = Buffer.from(body.dataBase64, 'base64')
                } else if (typeof body.path === 'string' && body.path.trim()) {
                  const packPath = body.path.trim()
                  if (fs.statSync(packPath).size > MAX_KNOWLEDGE_PACK_BYTES) {
                    return json(res, 413, { error: '知识包超过 50MB' })
                  }
                  buffer = fs.readFileSync(packPath)
                } else return json(res, 400, { error: '请提供知识包文件（dataBase64）或路径（path）' })
              } catch (error) {
                return json(res, 400, { error: '读取知识包失败：' + error.message })
              }
              if (buffer.length > MAX_KNOWLEDGE_PACK_BYTES) return json(res, 413, { error: '知识包超过 50MB' })
              try {
                return json(res, 200, knowledge.importLocalPack(buffer, { name: body.name, overwrite: body.overwrite === true }))
              } catch (error) {
                return json(res, 400, { error: errorText(error) })
              }
            }
            if (req.method === 'POST' && url.pathname === '/api/knowledge/local/remove') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              try {
                return json(res, 200, knowledge.removeLocalPack(body.id, body.revision))
              } catch (error) {
                return json(res, 400, { error: errorText(error) })
              }
            }
            if (req.method === 'GET' && url.pathname === '/api/knowledge/binding') {
              return json(res, 200, knowledge.bindingStatus(workspace))
            }
            if (req.method === 'GET' && url.pathname === '/api/knowledge/bindings') {
              return json(res, 200, { workspaces: knowledge.bindings() })
            }
            if (req.method === 'POST' && url.pathname === '/api/knowledge/bind') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              if (!body.workspace) return json(res, 400, { error: 'workspace required' })
              const result = await knowledge.bindData(body.workspace, body.bases || [], { sync: body.sync !== false })
              if (skillMarket && typeof skillMarket.ensureBundled === 'function') {
                skillMarket.ensureBundled(body.workspace).catch((error) => {
                  log('bundled skill install skipped: ' + error.message)
                  errorLog('skillmarket.ensure-bundled', error, { workspace: body.workspace, trigger: '/api/knowledge/bind' })
                })
              }
              return json(res, 200, result)
            }
            if (req.method === 'POST' && url.pathname === '/api/knowledge/sync') {
              let body
              try {
                body = readJsonBody(chunks)
              } catch {
                return json(res, 400, { error: 'invalid JSON' })
              }
              return json(res, 200, await knowledge.sync(body.base || undefined))
            }
            return json(res, 404, { error: 'not found' })
          } catch (error) {
            return json(res, 500, { error: errorText(error), code: error.code || 'KNOWLEDGE_ERROR' })
          }
        }
      } catch (error) {
        return json(res, 500, { error: errorText(error) })
      }
      try {
        if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              signedIn: signedIn(session),
              login: session.loginState,
              platform: session.baseUrl,
              knowledge: knowledge ? { workspaces: knowledge.bindings().length } : null,
            }),
          )
          return
        }
        if (url.pathname === '/login') {
          session.login({ open: true }).catch((error) => log('login failed: ' + error.message))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ started: true, state: session.loginState }))
          return
        }
        if (url.pathname === '/login/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(session.loginState))
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/models') {
          // Never trigger the device-link login from a model listing: it can take
          // minutes and would make every model picker spin while signed out.
          if (!signedIn(session)) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ object: 'list', data: [], signedIn: false }))
            return
          }
          try {
            const models = await listModelsWithTimeout(session)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                object: 'list',
                signedIn: true,
                data: models
                  .filter((m) => m && m.modelName && m.apiType !== 'embedding')
                  // The platform's maxContext is a stale 256K for every route;
                  // shared.js holds the windows the relay actually accepts.
                  .map((m) => ({
                    id: m.modelName,
                    object: 'model',
                    owned_by: 'yonyou',
                    name: m.displayName || m.modelName,
                    context_window: contextWindowOf(
                      m.modelName,
                      settings && typeof settings.get === 'function' ? settings.get().contextWindows : undefined,
                    ),
                  })),
              }),
            )
          } catch (error) {
            errorLog('gateway.models', error, { status: 500, url: '/v1/models' })
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: errorText(error), type: 'gateway_error' } }))
          }
          return
        }
        if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/messages')) {
          // Fail fast instead of holding the request open on a device-link login.
          // An expired JWT counts as signed out: otherwise the relay answers with
          // an English "not signed in" error that surfaces in the conversation.
          if (!signedIn(session)) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  message: '登录状态已过期：请在「用友交付」→「账号」页签重新登录后再试，或切换到其它模型',
                  code: 'YONYOU_NOT_SIGNED_IN',
                  type: 'yonyou_not_signed_in',
                },
              }),
            )
            return
          }
          const body = Buffer.concat(chunks)
          let upstream
          try {
            upstream = await session.chatCompletions(body)
          } catch (error) {
            const signedOut = Boolean(error && error.code === 'YONYOU_NOT_SIGNED_IN')
            errorLog('gateway.relay', error, { status: signedOut ? 401 : 502, url: url.pathname, requestBytes: body.length })
            res.writeHead(signedOut ? 401 : 502, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  message: errorText(error),
                  type: signedOut ? 'yonyou_not_signed_in' : 'gateway_error',
                  code: error && error.code ? error.code : undefined,
                },
              }),
            )
            return
          }
          const headers = { 'Content-Type': upstream.headers['content-type'] || 'application/json' }
          res.writeHead(upstream.statusCode || 502, headers)
          // The client can vanish mid-stream (stop button, page reload): free the
          // relay socket instead of draining a response nobody will read.
          res.on('close', () => {
            if (!res.writableEnded) upstream.destroy()
          })
          upstream.pipe(res)
          upstream.on('error', () => {
            if (!res.writableEnded) res.end()
          })
          return
        }
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }))
      } catch (error) {
        errorLog('gateway.http', error, { status: 500, method: req.method, url: req.url })
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: errorText(error), type: 'gateway_error' } }))
      }
    })
  })
  const port = options.port === 0 ? 0 : Number(options.port) || DEFAULT_GATEWAY_PORT
  await listenWithFallback(server, port)
  const actual = server.address().port
  boundPort = actual
  log('Yonyou gateway listening on http://127.0.0.1:' + actual + (uiOrigin ? ' (UI origin ' + uiOrigin + ')' : ''))
  return {
    server,
    port: actual,
    session,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
