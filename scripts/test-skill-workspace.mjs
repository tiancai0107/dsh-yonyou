/**
 * Workspace skills that predate this plugin (downloaded by the old Yonyou
 * Bridge app straight into <workspace>/.dsh/skills) must show up as installed
 * even though they never entered the plugin's private market cache.
 *
 * Run: node scripts/test-skill-workspace.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSkillMarket } from '../skillmarket.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yskill-'))
const dataDir = path.join(root, 'data')
const workspace = path.join(root, 'workspace')

function writeSkill(dir, name, description) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), '---', '', '# ' + name].join('\n'),
  )
}

// One skill in the plugin's private cache, one only in the workspace folder.
writeSkill(path.join(dataDir, 'skill', 'cached-skill'), 'cached-skill', '来自市场缓存的技能')
writeSkill(path.join(workspace, '.dsh', 'skills', 'local-skill'), 'local-skill', 'bridge 下载的本地技能')
fs.writeFileSync(
  path.join(workspace, '.dsh', 'skills', 'note.md'),
  ['---', 'name: note', 'description: 单文件技能', '---', '', '# note'].join('\n'),
)

let catalogCalls = 0
const session = {
  async apiJson() {
    catalogCalls += 1
    return {
      items: [
        { id: '1', name: '缓存技能卡片', version: '1.2.0', skillFolderNames: 'cached-skill' },
        { id: '2', name: '本地技能卡片', version: '1.0.0', skillFolderNames: 'local-skill' },
      ],
      page: 0,
      hasMore: false,
      totalElements: 2,
    }
  },
}
const market = createSkillMarket({ session, dataDir, log: () => {} })

const before = await market.describe(workspace)
const names = before.market.map((entry) => entry.name)
assert.ok(names.includes('cached-skill'), 'private cache skill listed')
assert.ok(names.includes('local-skill'), 'workspace-only skill listed')
assert.ok(names.includes('note'), 'workspace single-file skill listed')
assert.deepEqual(before.installed.sort(), ['local-skill', 'note'], 'workspace skills count as installed without skills.json')
assert.deepEqual(before.local.sort(), ['local-skill', 'note'], 'local list reported')
console.log('ok - workspace skills are visible before any save')

// A workspace folder that was deployed without ever being downloaded still
// belongs to a market entry: the pane must show that entry's title, not the
// kebab-case folder name, and group its folders as one package.
const localEntry = before.market.find((entry) => entry.name === 'local-skill')
assert.equal(localEntry.title, '本地技能卡片', 'workspace-only skill borrows the market title')
assert.equal(localEntry.bundleTitle, '本地技能卡片')
assert.equal(localEntry.bundleId, '2')
const localBundle = before.bundles.find((bundle) => bundle.id === 'market:2')
assert.ok(localBundle, 'deployed-only package is grouped on its market row')
assert.equal(localBundle.title, '本地技能卡片')
assert.equal(localBundle.local, true)
assert.equal(localBundle.skillCount, 1)
assert.equal(localBundle.fullyInstalled, true)
console.log('ok - deployed-only package shows its market title')

// The folder lookup is expensive: it must be remembered in the manifest so a
// pane refresh does not hit the catalog for the same folders again.
const callsAfterFirst = catalogCalls
const refreshed = await market.describe(workspace)
assert.equal(catalogCalls, callsAfterFirst, 'folder lookup cached in the manifest')
assert.ok(refreshed.bundles.some((bundle) => bundle.title === '本地技能卡片'), 'title survives a refresh')
console.log('ok - folder lookup survives a refresh')

// Saving must adopt the workspace skills into the record and never delete the
// ones the user kept checked; only the cached skill is actually copied.
const applied = await market.apply(workspace, ['cached-skill', 'local-skill', 'note'])
assert.deepEqual(applied.installed.sort(), ['cached-skill', 'local-skill', 'note'])
assert.ok(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'cached-skill', 'SKILL.md')), 'cached skill copied')
assert.ok(!fs.existsSync(path.join(workspace, '.dsh', 'skills', 'cached-skill', 'SKILL.md.lock')), 'no junk')
const store = JSON.parse(fs.readFileSync(path.join(dataDir, 'skills.json'), 'utf8'))
const key = Object.keys(store.workspaces)[0]
assert.deepEqual(store.workspaces[key].skills.sort(), ['cached-skill', 'local-skill', 'note'], 'record adopted local skills')
console.log('ok - saving adopts workspace skills into skills.json')

const after = await market.describe(workspace)
assert.deepEqual(after.installed.sort(), ['cached-skill', 'local-skill', 'note'])
assert.ok(after.market.find((entry) => entry.name === 'local-skill').local, 'workspace-only entry stays flagged local')
console.log('ok - saved workspace skills stay installed')

// The market catalog must report the workspace copies as downloaded/deployed
// instead of "未下载".
const marketView = await market.describeMarket(workspace, { page: 0, size: 50 })
const localCard = marketView.items.find((entry) => entry.folder === 'local-skill')
assert.ok(localCard, 'catalog maps the local folder')
assert.equal(localCard.downloaded, true)
assert.equal(localCard.deployed, true)
assert.equal(localCard.cached, false)
assert.equal(localCard.installed, true)
const cachedCard = marketView.items.find((entry) => entry.folder === 'cached-skill')
assert.equal(cachedCard.cached, true)
assert.equal(cachedCard.deployed, true)
console.log('ok - market cards show local skills as downloaded/deployed')

// Unchecking a previously adopted workspace skill removes it: removal was
// impossible before because it was never in the record.
await market.apply(workspace, ['cached-skill', 'local-skill'])
assert.ok(!fs.existsSync(path.join(workspace, '.dsh', 'skills', 'note.md')), 'unselected workspace skill removed')
const record = JSON.parse(fs.readFileSync(path.join(dataDir, 'skills.json'), 'utf8')).workspaces[key]
assert.deepEqual(record.skills.sort(), ['cached-skill', 'local-skill'])
console.log('ok - unselected adopted skill can be removed')

// A folder that was never adopted into the record (left over from the old app,
// or a git checkout) still shows up checked in the pane. A user save must
// delete it, otherwise the reload re-lists the folder and the checkbox springs
// back; the bundle bootstrap must keep its hands off such folders.
writeSkill(path.join(workspace, '.dsh', 'skills', 'never-adopted'), 'never-adopted', '旧版遗留技能')
const untrackedBefore = await market.describe(workspace)
assert.ok(untrackedBefore.installed.includes('never-adopted'), 'untracked leftover counts as installed')
const userSave = await market.apply(workspace, ['cached-skill', 'local-skill'], { removeUntracked: true })
assert.ok(userSave.removed.includes('never-adopted'), 'unchecking the leftover removes the folder')
assert.ok(!fs.existsSync(path.join(workspace, '.dsh', 'skills', 'never-adopted')), 'leftover folder gone')
const recordAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'skills.json'), 'utf8')).workspaces[key]
assert.deepEqual(recordAfter.skills.sort(), ['cached-skill', 'local-skill'], 'record unchanged by the leftover')
console.log('ok - unchecking a leftover folder actually deletes it')

writeSkill(path.join(workspace, '.dsh', 'skills', 'keep-me'), 'keep-me', '插件不拥有的目录')
await market.apply(workspace, ['cached-skill', 'local-skill'])
assert.ok(fs.existsSync(path.join(workspace, '.dsh', 'skills', 'keep-me', 'SKILL.md')), 'internal save keeps untracked folders')
console.log('ok - internal saves leave untracked folders alone')

fs.rmSync(root, { recursive: true, force: true })
console.log('\nall skill workspace checks passed')
