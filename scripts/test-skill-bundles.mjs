/**
 * One market entry can ship several SKILL.md folders. The downloaded pane must
 * treat that zip as one package: one row, one checkbox, and saving installs or
 * removes every skill it contains. A later package version may drop a skill;
 * its folder must not stay behind as an unrelated cache entry.
 *
 * Run: node scripts/test-skill-bundles.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSkillMarket } from '../skillmarket.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yskill-bundles-'))
const dataDir = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
const skillRoot = path.join(dataDir, 'skill')

function skillMd(name, description) {
  return ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), '---', '', '# ' + name].join('\n')
}

function writeSkill(folder, description) {
  const dir = path.join(skillRoot, folder)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd(folder, description))
}

/** Minimal stored-entry ZIP so download() can be tested without a zip CLI. */
function storedZip(files) {
  const parts = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name)
    const data = Buffer.from(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    parts.push(local, name, data)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(0x0800, 8)
    dir.writeUInt32LE(data.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(name.length, 28)
    dir.writeUInt32LE(offset, 42)
    central.push(dir, name)
    offset += 30 + name.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

const zipV2 = storedZip([
  { name: 'alpha/SKILL.md', data: skillMd('alpha', 'alpha 技能说明') },
  { name: 'alpha/scripts/run.sh', data: 'echo alpha' },
  { name: 'beta/SKILL.md', data: skillMd('beta', 'beta 技能说明') },
  { name: 'beta/references/guide.md', data: '# guide' },
])
const zipV3 = storedZip([
  { name: 'alpha/SKILL.md', data: skillMd('alpha', 'alpha 技能说明') },
  { name: 'alpha/scripts/run.sh', data: 'echo alpha v3' },
])

let currentZip = zipV2
const details = {
  21: {
    id: 21,
    name: '必打基础技能包',
    description: '包含 alpha 与 beta 两个技能的市场技能包',
    version: '2.0.0',
    icon: '📦',
    skillFolderNames: 'alpha,beta',
  },
  22: {
    id: 22,
    name: '多技能历史包',
    description: '旧缓存只知道第一个目录',
    version: '1.0.0',
    icon: '📦',
    skillFolderNames: 'legacy-a,legacy-b',
  },
}

const session = {
  async apiJson(pathname) {
    const single = /^\/api\/skill-market\/user-skills\/(\d+)$/.exec(pathname)
    if (single) {
      const item = details[Number(single[1])]
      if (item) return item
    }
    if (pathname.startsWith('/api/skill-market/user-skills?')) {
      return {
        items: [details[21]],
        page: 0,
        hasMore: false,
        totalElements: 1,
      }
    }
    throw new Error('unexpected apiJson: ' + pathname)
  },
  async apiBuffer() {
    return currentZip
  },
}
const market = createSkillMarket({ session, dataDir, log: () => {} })

// Downloading a multi-skill package extracts every folder but records it as one
// market entry.
await market.download(21, '2.0.0', {
  name: '必打基础技能包',
  description: '包含 alpha 与 beta 两个技能的市场技能包',
  icon: '📦',
  folders: ['alpha', 'beta'],
})
let manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.deepEqual(manifest.items['21'].folders, ['alpha', 'beta'], 'bundle folders are recorded')
assert.equal(manifest.items['21'].folder, 'alpha', 'first folder stays for compatibility')
assert.ok(fs.existsSync(path.join(skillRoot, 'alpha', 'scripts', 'run.sh')), 'all package files extracted')
assert.ok(fs.existsSync(path.join(skillRoot, 'beta', 'references', 'guide.md')))
console.log('ok - one download records the whole package')

// The pane receives one bundle that owns both cached skills.
let view = await market.describe(workspace)
assert.equal(view.bundles.length, 1, 'two skills collapse into one bundle')
const bundle = view.bundles[0]
assert.equal(bundle.market, true)
assert.equal(bundle.title, '必打基础技能包')
assert.equal(bundle.version, '2.0.0')
assert.equal(bundle.skillCount, 2)
assert.deepEqual(bundle.skills.map((skill) => skill.name), ['alpha', 'beta'])
assert.equal(bundle.fullyInstalled, false)
assert.equal(bundle.partiallyInstalled, false)
console.log('ok - cached skills group under their market package')

// Saving the bundle installs every child skill at once.
await market.apply(workspace, bundle.skills.map((skill) => skill.name))
assert.ok(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'alpha', 'SKILL.md')))
assert.ok(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'beta', 'SKILL.md')))
view = await market.describe(workspace)
assert.equal(view.bundles[0].installedCount, 2)
assert.equal(view.bundles[0].installedNames.length, 2)
assert.equal(view.bundles[0].fullyInstalled, true)
const marketView = await market.describeMarket(workspace, { page: 0, size: 10 })
const card = marketView.items.find((item) => item.id === 21)
assert.equal(card.skillCount, 2)
assert.equal(card.cachedCount, 2)
assert.equal(card.deployedCount, 2)
assert.equal(card.installed, true)
console.log('ok - one save installs the whole package')

// Removing one child marks the package as partially deployed; removing all
// children clears it from the workspace.
await market.apply(workspace, ['alpha'])
view = await market.describe(workspace)
assert.equal(view.bundles[0].installedCount, 1)
assert.equal(view.bundles[0].partiallyInstalled, true)
assert.equal(view.bundles[0].fullyInstalled, false)
assert.equal(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'beta')), false)
await market.apply(workspace, [])
view = await market.describe(workspace)
assert.equal(view.bundles[0].installedCount, 0)
assert.equal(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'alpha')), false)
console.log('ok - deselecting the package removes all of its skills')

// A newer version that no longer ships beta must delete the stale folder.
currentZip = zipV3
await market.download(21, '3.0.0', {
  name: '必打基础技能包',
  description: '包含 alpha 与 beta 两个技能的市场技能包',
  icon: '📦',
  folders: ['alpha'],
})
manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.deepEqual(manifest.items['21'].folders, ['alpha'])
assert.equal(fs.existsSync(path.join(skillRoot, 'beta')), false, 'dropped skill folder cleaned up')
view = await market.describe(workspace)
assert.equal(view.bundles.length, 1)
assert.equal(view.bundles[0].skillCount, 1)
assert.deepEqual(view.bundles[0].skills.map((skill) => skill.name), ['alpha'])
console.log('ok - package update drops skills it no longer ships')

// Legacy caches only knew the first folder; the whole bundle is backfilled from
// the platform and grouped before the pane renders.
writeSkill('legacy-a', 'legacy-a 技能说明')
writeSkill('legacy-b', 'legacy-b 技能说明')
manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
manifest.items['22'] = {
  folder: 'legacy-a',
  name: 'legacy-a',
  version: '1.0.0',
  downloadedAt: new Date().toISOString(),
}
fs.writeFileSync(path.join(dataDir, 'skill-market.json'), JSON.stringify(manifest, null, 2))
view = await market.describe(workspace)
const legacyBundle = view.bundles.find((item) => item.title === '多技能历史包')
assert.ok(legacyBundle, 'legacy bundle is grouped')
assert.equal(legacyBundle.skillCount, 2)
assert.deepEqual(legacyBundle.skills.map((skill) => skill.name), ['legacy-a', 'legacy-b'])
manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.deepEqual(manifest.items['22'].folders, ['legacy-a', 'legacy-b'], 'backfill persists the folder list')
console.log('ok - legacy cache entries regain their whole package')

fs.rmSync(root, { recursive: true, force: true })
console.log('\nall skill bundle checks passed')
