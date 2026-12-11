/**
 * Checks that failures shown in the panel and under the conversation are
 * Chinese and actionable instead of raw upstream English / nginx HTML:
 *   - adapter.describeFailure mapping (all known upstream shapes)
 *   - adapter.stream with nginx 504 HTML, relay handshake timeout, SSE error
 *   - gateway refuses an expired JWT with a 401 Chinese message
 *
 * Run: node scripts/test-failure-text.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { YonyouAdapter, describeFailure } from '../adapter.js'
import { startGateway } from '../gateway.js'
import { YonyouSession } from '../auth.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-yonyou-failure-text-'))

function okay(message) {
  console.log('ok - ' + message)
}

function unsignedJwt(payload) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return part({ alg: 'none', typ: 'JWT' }) + '.' + part(payload) + '.signature'
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function lastFailure(chunks) {
  const finish = chunks.filter((chunk) => chunk && chunk.type === 'finish').at(-1)
  assert.ok(finish && finish.reason && finish.reason.kind === 'error', 'expected an error finish')
  return finish.reason.failure
}

const request = { model: 'm1', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }

// 1. describeFailure mapping --------------------------------------------------
{
  const cases = [
    ['Upstream connect failed (channel 109): handshake timed out after 20000ms', { code: 'YONYOU_STREAM' }, /上游连接超时（约 20 秒）/],
    ['Internal Server Error (request_id: 0f5f06da-1111)', { code: 'YONYOU_RELAY' }, /上游服务内部错误（请求编号 0f5f06da-1111）/],
    ['<html>\r\n<head><title>504 Gateway Time-out</title></head><body><center>nginx/1.28.3</center></body></html>', { code: 'YONYOU_RELAY', httpStatus: 502 }, /上游服务响应超时（504）/],
    ['Yonyou account is not signed in', { code: 'YONYOU_RELAY', httpStatus: 401 }, /登录状态已过期/],
    ['session-token failed: HTTP 401 {"error":"expired"}', { code: 'YONYOU_GATEWAY' }, /登录状态已过期/],
    ['fetch failed', { code: 'YONYOU_GATEWAY' }, /本地网关连接失败/],
    ['request timeout', { code: 'YONYOU_RELAY' }, /请求超时/],
    ['Yonyou relay returned an empty stream', { code: 'EMPTY_RESPONSE' }, /上游没有返回内容/],
    ['身份校验暂不可用，请稍后重试', { code: 'YONYOU_RELAY' }, /身份校验暂不可用/],
    ['something totally unknown happened', { code: 'YONYOU_RELAY' }, /上游服务异常/],
  ]
  for (const [input, options, expected] of cases) {
    const text = describeFailure(input, options)
    assert.match(text, expected, input)
    assert.ok(!/nginx|handshake|Internal Server Error/i.test(text), 'raw English leaked for: ' + input)
  }
  okay('failure text mapping is Chinese and actionable')
}

// 2. nginx 504 HTML from the relay -------------------------------------------
{
  const html = '<html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n<body>\r\n<center><h1>504 Gateway Time-out</h1></center>\r\n<hr><center>nginx/1.28.3</center>\r\n</body>\r\n</html>\r\n'
  const upstream = http.createServer((_, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html' })
    res.end(html)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  try {
    const adapter = new YonyouAdapter({
      baseURL: 'http://127.0.0.1:' + upstream.address().port + '/v1',
      log: () => {},
      errorLog: () => {},
    })
    const failure = lastFailure(await collect(adapter.stream(request)))
    assert.equal(failure.code, 'YONYOU_RELAY')
    assert.match(failure.message, /上游服务响应超时（504）/)
  } finally {
    await new Promise((resolve) => upstream.close(resolve))
  }
  okay('adapter never shows the nginx HTML page')
}

// 3. relay handshake timeout in a JSON error and in an SSE error event --------
{
  const relay = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let model = ''
      try {
        model = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').model
      } catch {}
      if (model === 'sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"error":{"message":"Upstream connect failed (channel 109): handshake timed out after 20000ms"}}\n\n')
        return
      }
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Upstream connect failed (channel 109): handshake timed out after 20000ms' } }))
    })
  })
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + relay.address().port + '/v1'
  try {
    const json = lastFailure(await collect(new YonyouAdapter({ baseURL: base, log: () => {}, errorLog: () => {} }).stream(request)))
    assert.match(json.message, /上游连接超时（约 20 秒）/, 'relay JSON error should be localized')

    const sse = lastFailure(
      await collect(new YonyouAdapter({ baseURL: base, log: () => {}, errorLog: () => {} }).stream({ ...request, model: 'sse' })),
    )
    assert.equal(sse.code, 'YONYOU_STREAM')
    assert.match(sse.message, /上游连接超时（约 20 秒）/, 'SSE error event should be localized')
  } finally {
    await new Promise((resolve) => relay.close(resolve))
  }
  okay('relay handshake timeout is localized (JSON + SSE)')
}

// 4. gateway refuses an expired JWT with a Chinese 401 -----------------------
{
  const dir = fs.mkdtempSync(path.join(tempRoot, 'gateway-'))
  const session = new YonyouSession({ platformBaseUrl: 'http://127.0.0.1:1', dataDir: dir, autoLogin: false, log: () => {} })
  const expired = unsignedJwt({ sub: 'demo', exp: Math.floor(Date.now() / 1000) - 3600 })
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ deviceId: 'device', jwt: expired }))
  const gateway = await startGateway({ session, dataDir: dir, port: 0, log: () => {} })
  try {
    const base = 'http://127.0.0.1:' + gateway.port
    const completions = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    })
    assert.equal(completions.status, 401)
    const body = await completions.json()
    assert.equal(body.error.code, 'YONYOU_NOT_SIGNED_IN')
    assert.match(body.error.message, /登录状态已过期/)
    assert.ok(!/not signed in|session expired/i.test(body.error.message), 'English auth wording leaked')

    const account = await fetch(base + '/api/account')
    assert.equal((await account.json()).signedIn, false, 'an expired JWT must report signed out')

    const models = await fetch(base + '/v1/models')
    assert.equal((await models.json()).signedIn, false, 'model listing must not claim signed in')
  } finally {
    await gateway.close()
  }
  okay('expired JWT is a Chinese 401 before any relay call')
}

fs.rmSync(tempRoot, { recursive: true, force: true })
console.log('\nall failure-text checks passed')
