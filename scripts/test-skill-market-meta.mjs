/**
 * The downloaded-skills pane must identify a cached skill with the same labels
 * the user saw on the market card (title + blurb + version), not just the
 * kebab-case cache folder and the SKILL.md abstract. Older cache entries only
 * stored the folder, so the plugin backfills them from the market by id.
 *
 * Run: node scripts/test-skill-market-meta.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSkillMarket } from '../skillmarket.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yskill-meta-'))
const dataDir = path.join(root, 'data')
const workspace = path.join(root, 'workspace')

function writeSkill(folder, name, description) {
  const dir = path.join(dataDir, 'skill', folder)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), '---', '', '# ' + name].join('\n'),
  )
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

// Legacy cache entry: manifest only remembered the folder, exactly like caches
// downloaded before display metadata was stored.
writeSkill('legacy-skill', 'legacy-skill', '技能自带的长说明')
fs.mkdirSync(dataDir, { recursive: true })
fs.writeFileSync(path.join(dataDir, 'skill-market.json'), JSON.stringify({
  version: 1,
  items: { 9: { folder: 'legacy-skill', name: 'legacy-skill', version: '1.4.0', downloadedAt: new Date().toISOString() } },
}, null, 2))

const zip = storedZip([{
  name: 'downloaded-skill/SKILL.md',
  data: ['---', 'name: downloaded-skill', 'description: 下载技能自带的长说明', '---', '', '# downloaded-skill'].join('\n'),
}])

const session = {
  async apiJson(pathname) {
    if (pathname === '/api/skill-market/user-skills/9') {
      return { id: 9, name: '旧缓存市场名称', description: '旧缓存市场简介', version: '1.4.0', icon: '📦' }
    }
    if (pathname === '/api/skill-market/user-skills/261') {
      return {
        id: 261,
        name: ' 启动会技能 ',
        description: '官方简介',
        version: '1.0.8',
        icon: '📦',
        categoryGroup: 'delivery',
        category: 'project_management',
        tags: [' PPT ', '交付'],
        skillFolderNames: 'kickoff-ppt-generator',
        zipFileSize: 2048,
        downloadCount: 2009,
        invocationCount: 814,
        avgRating: 4.8,
        ratingCount: 5,
        uploaderName: '发布者',
        scopeName: '集团总部',
        updatedAt: '2026-08-12T09:02:39',
        docUrl: 'https://docs.example.com/skill',
        promptTemplate: '请生成{{name}}的启动会PPT',
        versions: [{ status: 'active', changelog: '更新展示版式' }],
      }
    }
    if (pathname.startsWith('/api/skill-market/user-skills?')) {
      return {
        items: [
          { id: 12, name: '下载技能市场名称', description: '下载技能市场简介', version: '2.0.0', icon: '📦', skillFolderNames: 'downloaded-skill' },
          { id: 13, name: '页面补全名称', description: '页面补全简介', version: '1.0.0', icon: '📦', skillFolderNames: 'page-skill' },
        ],
        page: 0,
        hasMore: false,
        totalElements: 2,
      }
    }
    throw new Error('unexpected apiJson: ' + pathname)
  },
  async apiBuffer() {
    return zip
  },
}
const market = createSkillMarket({ session, dataDir, log: () => {} })

// Opening the pane backfills legacy entries by market id.
const view = await market.describe(workspace)
const legacy = view.market.find((entry) => entry.name === 'legacy-skill')
assert.ok(legacy, 'legacy cache entry listed')
assert.equal(legacy.title, '旧缓存市场名称', 'legacy entry uses the market title')
assert.equal(legacy.marketDescription, '旧缓存市场简介', 'legacy entry uses the market blurb')
assert.equal(legacy.version, '1.4.0')
assert.equal(legacy.description, '技能自带的长说明', 'SKILL.md abstract is kept for the details view')
const manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.equal(manifest.items['9'].title, '旧缓存市场名称', 'backfill persisted')
assert.equal(manifest.items['9'].metaCheckedAt, undefined, 'successful backfill leaves no retry marker')
console.log('ok - legacy cache entries get market labels')

// Downloading stores the labels supplied by the market card in the manifest.
await market.download(12, '2.0.0', { name: '下载技能市场名称', description: '下载技能市场简介', icon: '📦' })
const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.equal(stored.items['12'].folder, 'downloaded-skill')
assert.equal(stored.items['12'].title, '下载技能市场名称')
assert.equal(stored.items['12'].description, '下载技能市场简介')
assert.equal(stored.items['12'].version, '2.0.0')
assert.ok(fs.existsSync(path.join(dataDir, 'skill', 'downloaded-skill', 'SKILL.md')), 'zip extracted')
const afterDownload = await market.describe(workspace)
const downloaded = afterDownload.market.find((entry) => entry.name === 'downloaded-skill')
assert.equal(downloaded.title, '下载技能市场名称')
assert.equal(downloaded.marketDescription, '下载技能市场简介')
console.log('ok - download keeps the market card labels')

// Browsing the market also backfills entries present on that page.
writeSkill('page-skill', 'page-skill', '页面技能长说明')
fs.writeFileSync(path.join(dataDir, 'skill-market.json'), JSON.stringify({
  version: 1,
  items: {
    9: { folder: 'legacy-skill', name: 'legacy-skill', version: '1.4.0', title: '旧缓存市场名称', description: '旧缓存市场简介' },
    12: { folder: 'downloaded-skill', name: 'downloaded-skill', version: '2.0.0', title: '下载技能市场名称', description: '下载技能市场简介' },
    13: { folder: 'page-skill', name: 'page-skill', version: '1.0.0' },
  },
}, null, 2))
const marketView = await market.describeMarket(workspace, { page: 0, size: 10 })
const pageCard = marketView.items.find((entry) => entry.id === 13)
assert.equal(pageCard.cached, true)
assert.equal(pageCard.updateAvailable, false)
const filled = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-market.json'), 'utf8'))
assert.equal(filled.items['13'].title, '页面补全名称', 'market browsing backfills the cache entry')
assert.equal(filled.items['13'].description, '页面补全简介')
console.log('ok - market cards backfill cache metadata')

// The detail drawer asks for the full official card by id.
const official = await market.marketMeta(261)
assert.equal(official.name, '启动会技能', 'official title is trimmed')
assert.deepEqual(official.tags, ['PPT', '交付'], 'official tags are trimmed and limited')
assert.deepEqual(official.folders, ['kickoff-ppt-generator'])
assert.equal(official.rating, 4.8)
assert.equal(official.downloads, 2009)
assert.equal(official.uploader, '发布者')
assert.equal(official.organization, '集团总部')
assert.equal(official.docUrl, 'https://docs.example.com/skill')
assert.equal(official.promptTemplate, '请生成{{name}}的启动会PPT')
assert.equal(official.changelog, '更新展示版式')
console.log('ok - official drawer metadata is normalized')

fs.rmSync(root, { recursive: true, force: true })
console.log('\nall skill market metadata checks passed')
