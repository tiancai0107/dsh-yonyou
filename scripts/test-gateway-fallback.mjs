/**
 * Loopback listener fallback: when the preferred port is already owned by
 * another program the gateway must bind the next free one and answer there.
 * The panel finds that port through the Host-published `__DSH_YONYOU_GATEWAY__`
 * global / `/yonyou/gateway.json`, so a conflict must never take the plugin
 * down. Run with `node scripts/test-gateway-fallback.mjs`.
 */

import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_GATEWAY_PORT, startGateway } from '../gateway.js'

const FALLBACK_SPAN = 20

function occupyPort() {
  const server = http.createServer((_req, res) => res.end('busy'))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname, headers: { host: '127.0.0.1:' + port } }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      })
      .on('error', reject)
  })
}

assert.ok(Number.isInteger(DEFAULT_GATEWAY_PORT), 'DEFAULT_GATEWAY_PORT must be exported')

const blocker = await occupyPort()
const preferred = blocker.address().port
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yonyou-gateway-'))

try {
  const gateway = await startGateway({ dataDir, port: preferred, log: () => {}, errorLog: () => {} })
  assert.notStrictEqual(gateway.port, preferred, 'gateway must not reuse an occupied port')
  assert.ok(gateway.port > preferred && gateway.port <= preferred + FALLBACK_SPAN, 'fallback out of range: ' + gateway.port)

  const health = await get(gateway.port, '/health')
  assert.strictEqual(health.status, 200, 'health status: ' + health.status)
  assert.ok(health.body.length > 0, 'health body must not be empty')

  await gateway.close()
  console.log('ok gateway fallback:', preferred, '->', gateway.port)
} finally {
  await new Promise((resolve) => blocker.close(resolve))
  fs.rmSync(dataDir, { recursive: true, force: true })
}
