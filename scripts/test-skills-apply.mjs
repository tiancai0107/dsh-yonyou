/**
 * The panel's 保存 button talks to POST /api/skills/apply. The route must pass
 * the user-save flag through to skillMarket.apply, because that is what makes
 * unchecking a never-adopted leftover folder delete it (see
 * scripts/test-skill-workspace.mjs). A regression here silently turns the
 * checkbox off and on again after a reload.
 *
 * Run: node scripts/test-skills-apply.mjs
 */
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { startGateway } from '../gateway.js'

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        headers: {
          host: '127.0.0.1:' + port,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yonyou-skills-apply-'))
const calls = []
const skillMarket = {
  async describe(workspace) {
    calls.push(['describe', workspace])
    // Mirror skillMarket.describe(): the panel reads workspace/target/market/
    // bundles/installed/local/global, so the fake must expose every key.
    return {
      workspace: workspace || null,
      target: workspace ? path.join(workspace, '.dsh', 'skills') : null,
      market: [],
      bundles: [],
      installed: [],
      local: [],
      global: [],
    }
  },
  async apply(workspace, names, options) {
    calls.push(['apply', workspace, names, options])
    return { workspace, installed: names, removed: [], unknown: [] }
  },
}

try {
  const gateway = await startGateway({ dataDir, port: 0, skillMarket, log: () => {}, errorLog: () => {} })

  const saved = await request(gateway.port, 'POST', '/api/skills/apply', { workspace: 'C:/tmp/ws', skills: ['kept-skill'] })
  assert.strictEqual(saved.status, 200, 'apply status: ' + saved.status + ' ' + saved.body)
  const applyCall = calls.find((entry) => entry[0] === 'apply')
  assert.ok(applyCall, 'skillMarket.apply must be called')
  assert.deepEqual(applyCall[2], ['kept-skill'], 'selected skills forwarded')
  assert.strictEqual(applyCall[3] && applyCall[3].removeUntracked, true, 'user save must clean untracked leftovers')

  const listed = await request(gateway.port, 'GET', '/api/skills?workspace=C%3A%2Ftmp%2Fws')
  assert.strictEqual(listed.status, 200, 'list status: ' + listed.status + ' ' + listed.body)
  assert.ok(calls.some((entry) => entry[0] === 'describe'), 'skillMarket.describe must be called')
  const listedBody = JSON.parse(listed.body)
  assert.deepEqual(
    Object.keys(listedBody).sort(),
    ['bundles', 'global', 'installed', 'local', 'market', 'target', 'workspace'],
    'list response keys: ' + listed.body,
  )
  assert.strictEqual(listedBody.workspace, 'C:/tmp/ws', 'list response echoes workspace')

  await gateway.close()
  console.log('ok - save route forwards removeUntracked, list route reads describe')
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true })
}
