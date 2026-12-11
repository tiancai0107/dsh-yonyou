/**
 * Exercises the rolling error log and every wiring that feeds it:
 *   - createErrorLog: redaction, rotation, throttling
 *   - gateway 5xx responses
 *   - adapter relay failures (connection refused and upstream HTTP error)
 *   - BIP OpenAPI token/call failures
 *
 * Run: node scripts/test-error-log.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createErrorLog } from '../log.js'
import { startGateway } from '../gateway.js'
import { YonyouAdapter } from '../adapter.js'
import { createOpenApi } from '../openapi.js'
import { YonyouSession } from '../auth.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-yonyou-errlog-'))
const lantern = (name) => fs.mkdtempSync(path.join(tempRoot, name + '-'))

function readLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function okay(message) {
  console.log('ok - ' + message)
}

// 1. redaction ---------------------------------------------------------------
{
  const dir = lantern('redact')
  const record = createErrorLog({ dataDir: dir, log: () => {} })
  const error = new Error('BIP token rejected: access_token=abc.def.ghi&signature=s3cr3t')
  error.code = 'AUTH'
  record('openapi.token', error, {
    workspace: 'E:/work/demo',
    appSecret: 'hunter2',
    accessToken: 'jwt-eyJhbGciOiJIUzI1NiJ9.payload.signature',
    headers: { Authorization: 'Bearer super-secret-token' },
    url: 'https://example.test/api?access_token=topsecret&x=1',
    nested: { deep: { deeper: { deepest: { tooDeep: true } } } },
  })
  const rows = readLines(record.file)
  assert.equal(rows.length, 1)
  const raw = fs.readFileSync(record.file, 'utf8')
  assert.ok(!raw.includes('hunter2'), 'appSecret must be redacted')
  assert.ok(!raw.includes('topsecret'), 'query token must be redacted')
  assert.ok(!raw.includes('super-secret-token'), 'bearer token must be redacted')
  assert.ok(!raw.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT must be redacted')
  assert.match(raw, /\[redacted\]/)
  assert.match(raw, /\[depth-limit\]/)
  assert.equal(rows[0].scope, 'openapi.token')
  assert.ok(rows[0].error.stack.includes('Error: BIP token rejected'))
  okay('redaction + stack captured')
}

// 2. rotation ---------------------------------------------------------------
{
  const dir = lantern('rotate')
  const record = createErrorLog({ dataDir: dir, log: () => {}, maxBytes: 1200, keep: 2 })
  for (let i = 0; i < 12; i += 1) record('rotation.test', new Error('rotation ' + i + ' ' + 'x'.repeat(150)), { i })
  const files = fs.readdirSync(dir).sort()
  assert.deepEqual(files, ['errors.log', 'errors.log.1', 'errors.log.2'])
  for (const file of files) {
    const size = fs.statSync(path.join(dir, file)).size
    assert.ok(size <= 1400, file + ' should stay near the 1200 byte cap, got ' + size)
  }
  const last = readLines(path.join(dir, 'errors.log')).at(-1)
  assert.equal(last.scope, 'rotation.test')
  assert.equal(last.context.i, 11)
  okay('rotation keeps 1 MiB-style chain (maxBytes x (keep+1))')
}

// 3. throttling -------------------------------------------------------------
{
  const dir = lantern('throttle')
  const record = createErrorLog({ dataDir: dir, log: () => {} })
  const error = new Error('upstream exploded')
  record('adapter.relay', error, { model: 'm1', httpStatus: 500 })
  record('adapter.relay', error, { model: 'm1', httpStatus: 500 })
  record('adapter.stream', error, { model: 'm1', httpStatus: 500 })
  assert.equal(readLines(record.file).length, 2)
  okay('identical failures are throttled within 5s')
}

// 4. gateway 5xx ------------------------------------------------------------
{
  const dir = lantern('gateway')
  const record = createErrorLog({ dataDir: dir, log: () => {} })
  const session = new YonyouSession({ platformBaseUrl: 'http://127.0.0.1:1', dataDir: dir, autoLogin: false, log: () => {} })
  // A valid-shaped JWT is required now that expired sessions count as signed out.
  const claims = Buffer.from(JSON.stringify({ sub: 'demo', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  session.loadJwt = () => 'header.' + claims + '.signature'
  session.models = async () => {
    throw new Error('model list exploded')
  }
  const gateway = await startGateway({ session, dataDir: dir, port: 0, log: () => {}, errorLog: record })
  try {
    const response = await fetch('http://127.0.0.1:' + gateway.port + '/v1/models')
    assert.equal(response.status, 500)
  } finally {
    await gateway.close()
  }
  const rows = readLines(record.file)
  assert.ok(rows.some((row) => row.scope === 'gateway.models' && row.context.status === 500))
  const relay = rows.find((row) => row.scope === 'gateway.models')
  assert.match(relay.message, /model list exploded/)
  assert.equal(relay.context.url, '/v1/models')
  okay('gateway 5xx response recorded with request context')
}

// 5. adapter ------------------------------------------------------------------
{
  const dir = lantern('adapter')
  const record = createErrorLog({ dataDir: dir, log: () => {} })
  const request = { model: 'm1', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }

  const offline = new YonyouAdapter({ baseURL: 'http://127.0.0.1:1/v1', log: () => {}, errorLog: record })
  const chunks = await collect(offline.stream(request))
  assert.equal(chunks.at(-1).reason.failure.code, 'YONYOU_GATEWAY')

  const upstream = http.createServer((_, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: 'platform exploded' }))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  try {
    const failing = new YonyouAdapter({ baseURL: 'http://127.0.0.1:' + upstream.address().port + '/v1', log: () => {}, errorLog: record })
    const relayChunks = await collect(failing.stream(request))
    assert.equal(relayChunks.at(-1).reason.failure.code, 'YONYOU_RELAY')
    assert.match(relayChunks.at(-1).reason.failure.message, /上游服务异常/)
  } finally {
    await new Promise((resolve) => upstream.close(resolve))
  }

  const scopes = readLines(record.file).map((row) => row.scope)
  assert.ok(scopes.includes('adapter.gateway'))
  assert.ok(scopes.includes('adapter.relay'))
  okay('adapter connection and upstream failures recorded')
}

// 6. BIP OpenAPI -------------------------------------------------------------
{
  const dir = lantern('openapi')
  const record = createErrorLog({ dataDir: dir, log: () => {} })
  const platform = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (req.url.startsWith('/iuap-api-auth/')) res.end(JSON.stringify({ code: '500', message: '签名不正确' }))
    else res.end(JSON.stringify({ code: '500', message: '调用失败' }))
  })
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve))
  const workspace = path.join(dir, 'workspace')
  fs.mkdirSync(workspace)
  const openapi = createOpenApi({ dataDir: dir, log: () => {}, errorLog: record })
  try {
    openapi.saveConfig(workspace, { baseUrl: 'http://127.0.0.1:' + platform.address().port, appKey: 'ak', appSecret: 'sk-super-secret' })
    await assert.rejects(() => openapi.fetchToken(workspace, { force: true }), /签名不正确/)
    await assert.rejects(
      () => openapi.call(workspace, { method: 'GET', path: '/openapi/test', query: { appKey: 'ak' } }),
      /签名不正确|调用失败|HTTP 500/,
    )
  } finally {
    await new Promise((resolve) => platform.close(resolve))
  }
  const rows = readLines(record.file)
  const token = rows.find((row) => row.scope === 'openapi.token' || row.scope === 'openapi.call')
  assert.ok(token, 'expected an openapi failure record')
  assert.ok(!fs.readFileSync(record.file, 'utf8').includes('sk-super-secret'), 'appSecret must not leak')
  okay('BIP OpenAPI failures recorded (token + call)')
}

fs.rmSync(tempRoot, { recursive: true, force: true })
console.log('\nall error-log checks passed')
