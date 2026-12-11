/**
 * Two things must hold across gateway/tool process boundaries and plugin
 * restarts:
 *   1. the workspace contract file (`<workspace>/.dsh/yonyou/openapi.env`) is
 *      written from saved credentials and removed on reset, because skills read
 *      that file instead of guessing a skill author's env naming;
 *   2. the internally cached BIP access_token survives restarts and is
 *      invalidated by save/reset.
 *
 * Run: node scripts/test-openapi-cache.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOpenApi } from '../openapi.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yopenapi-'))
const dataDir = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
const envFile = path.join(workspace, '.dsh', 'yonyou', 'openapi.env')
// openapi.js normalizes workspace keys (lowercase + forward slashes on Windows).
const key = process.platform === 'win32' ? workspace.replace(/\\/g, '/').toLowerCase() : workspace
const quiet = { log: () => {}, errorLog: () => {} }

const api = createOpenApi({ dataDir, ...quiet })
assert.equal(api.status(workspace).configured, false)
assert.equal(api.writeWorkspaceEnv(workspace), '')
assert.equal(fs.existsSync(envFile), false)

api.saveConfig(workspace, { baseUrl: 'https://example.com', appKey: 'key', appSecret: 'secret' })
assert.equal(api.status(workspace).configured, true)
assert.equal(api.status(workspace).cached, false)
assert.equal(api.status(workspace).envFile, envFile)
assert.equal(fs.existsSync(envFile), true)
const body = fs.readFileSync(envFile, 'utf8')
assert.match(body, /^# managed by dsh-yonyou/)
assert.match(body, /YONYOU_OPENAPI_BASE_URL=https:\/\/example\.com/)
assert.match(body, /YONYOU_OPENAPI_APP_KEY=key/)
assert.match(body, /YONYOU_OPENAPI_APP_SECRET=secret/)
if (process.platform !== 'win32') assert.equal(fs.statSync(envFile).mode & 0o777, 0o600)

// A new plugin lifetime still sees the contract file and the token cache.
const tokenFile = path.join(dataDir, 'openapi-tokens.json')
fs.writeFileSync(tokenFile, JSON.stringify({ workspaces: { [key]: { token: 'tok', expiresAt: Date.now() + 3600 * 1000 } } }))
const otherProcess = createOpenApi({ dataDir, ...quiet })
assert.equal(otherProcess.status(workspace).cached, true)
assert.ok(otherProcess.status(workspace).expiresAt)
assert.equal(otherProcess.status(workspace).envFile, envFile)

// Expired tokens are ignored, not reported as cached.
fs.writeFileSync(tokenFile, JSON.stringify({ workspaces: { [key]: { token: 'old', expiresAt: Date.now() - 1000 } } }))
assert.equal(createOpenApi({ dataDir, ...quiet }).status(workspace).cached, false)

// A token fetched with different credentials is discarded instead of reused.
fs.writeFileSync(tokenFile, JSON.stringify({ workspaces: { [key]: { token: 'tok', expiresAt: Date.now() + 3600 * 1000, fingerprint: 'other-credentials' } } }))
assert.equal(createOpenApi({ dataDir, ...quiet }).status(workspace).cached, false)
assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).workspaces[key], undefined)

// Saving credentials again invalidates the cached token on disk and refreshes
// the contract file.
fs.writeFileSync(tokenFile, JSON.stringify({ workspaces: { [key]: { token: 'tok', expiresAt: Date.now() + 3600 * 1000 } } }))
const afterSave = createOpenApi({ dataDir, ...quiet })
afterSave.saveConfig(workspace, { baseUrl: 'https://example.com', appKey: 'key' })
assert.equal(afterSave.status(workspace).cached, false)
assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).workspaces[key], undefined)
assert.equal(fs.existsSync(envFile), true)

// Activation repairs a missing contract file for already-configured workspaces.
fs.rmSync(envFile, { force: true })
assert.equal(fs.existsSync(envFile), false)
assert.equal(createOpenApi({ dataDir, ...quiet }).ensureWorkspaceEnvs(), 1)
assert.equal(fs.existsSync(envFile), true)

// Resetting the workspace drops credentials, the token and the contract file.
fs.writeFileSync(tokenFile, JSON.stringify({ workspaces: { [key]: { token: 'tok', expiresAt: Date.now() + 3600 * 1000 } } }))
const afterReset = createOpenApi({ dataDir, ...quiet })
afterReset.reset(workspace)
assert.equal(afterReset.status(workspace).configured, false)
assert.equal(afterReset.status(workspace).cached, false)
assert.equal(afterReset.status(workspace).envFile, null)
assert.equal(fs.existsSync(envFile), false)
assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).workspaces[key], undefined)
assert.equal(afterReset.ensureWorkspaceEnvs(), 0)

fs.rmSync(root, { recursive: true, force: true })
console.log('ok: workspace openapi.env contract and token cache persist across instances and are invalidated by save/reset')
