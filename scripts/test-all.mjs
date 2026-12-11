/**
 * Run every scripts/test-*.mjs in sequence and fail if any of them fails.
 *
 * The individual tests each start a loopback gateway or write their own session
 * files. Running them one at a time keeps the diagnostics readable and avoids
 * port/temp collisions; the aggregate exit code is what `npm test` checks.
 *
 * A JWT exported by the developer environment (YONYOU_JWT) would override the
 * per-test session.json that the auth tests deliberately write, flipping their
 * expected outcome, so the child processes never inherit it.
 *
 * Run: node scripts/test-all.mjs (or npm test)
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(import.meta.url)
const root = path.resolve(path.dirname(here), '..')
const self = path.basename(here)
const tests = fs
  .readdirSync(path.join(root, 'scripts'))
  .filter((name) => name.startsWith('test-') && name.endsWith('.mjs') && name !== self)
  .sort()

if (tests.length === 0) {
  console.error('找不到任何 scripts/test-*.mjs')
  process.exit(1)
}

const env = { ...process.env }
delete env.YONYOU_JWT

const failures = []
for (const name of tests) {
  console.log(`# ${name}`)
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', name)], { cwd: root, env, stdio: 'inherit' })
  if (result.error) failures.push(`${name}: ${result.error.message}`)
  else if (result.status !== 0) failures.push(`${name}: exit ${result.status === null ? result.signal : result.status}`)
}

if (failures.length > 0) {
  console.error(`失败 ${failures.length}/${tests.length}：`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log(`ok: ${tests.length} 个测试脚本全部通过`)
