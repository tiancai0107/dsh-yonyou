#!/usr/bin/env node
/**
 * knowledge-pack-builder
 *
 * Turn a directory of Markdown into a DSH Yonyou knowledge pack:
 *   - add `<a id="Ln"></a>` anchors to sources/normalized/*.md
 *   - create/complete manifest.json and KNOWLEDGE.md
 *   - validate citations ([source:<id>:L<n>])
 *   - zip into dist/<id>-r<revision>.zip
 *
 * Usage:
 *   node build.mjs --dir ./my-kb --id my-kb --name "我的知识库" --revision 1
 *   node build.mjs --dir ./my-kb --no-zip
 *   node build.mjs --dir ./my-kb --reanchor
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const SCHEMA = 'knowledge-pack/v2'

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    if (key === 'no-zip') { out.noZip = true; continue }
    if (key === 'reanchor') { out.reanchor = true; continue }
    if (key === 'rebuild-sources') { out.rebuildSources = true; continue }
    if (key === 'help') { out.help = true; continue }
    out[key] = argv[index + 1]
    index += 1
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log('node build.mjs --dir <pack> [--id <id>] [--name <name>] [--revision N] [--description <text>] [--out <zip>] [--no-zip] [--reanchor] [--rebuild-sources]')
  process.exit(0)
}
if (!args.dir) {
  console.error('缺少 --dir <知识包目录>')
  process.exit(2)
}

const dir = path.resolve(args.dir)
const errors = []
const warnings = []

// Fail before any write: a mistyped --dir must not silently create a new empty
// pack somewhere and then report success.
if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  errors.push('知识包目录不存在或不是目录：' + dir)
  console.log(
    JSON.stringify(
      { ok: false, id: String(args.id || '').trim(), name: String(args.name || '').trim(), revision: Number(args.revision || 1), dir, sources: 0, wiki: 0, zip: null, warnings, errors },
      null,
      2,
    ),
  )
  process.exit(1)
}

function rel(file) {
  return path.relative(dir, file).split(path.sep).join('/')
}

function walk(root, out = []) {
  if (!fs.existsSync(root)) return out
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function titleOf(text) {
  const front = /^---\n([\s\S]*?)\n---/.exec(text)
  if (front) {
    const match = /^title:\s*(.+)$/m.exec(front[1])
    if (match) return match[1].trim().replace(/^["']|["']$/g, '')
  }
  const heading = /^#{1,6}\s+(.+)$/m.exec(text)
  return heading ? heading[1].trim() : ''
}

function stripFrontmatter(text) {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, '')
}

// ---------------------------------------------------------------- zip writer

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | Math.floor(date.getSeconds() / 2)
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, day }
}

function zip(entries) {
  const parts = []
  const central = []
  let offset = 0
  const now = new Date()
  const { time, day } = dosDateTime(now)
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const compressed = zlib.deflateRawSync(data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, name, compressed)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(8, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(day, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(compressed.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([header, name]))
    offset += local.length + name.length + compressed.length
  }
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, centralBuffer, end])
}

// ---------------------------------------------------------------- anchors

const ANCHOR_RE = /<a id="L(\d+)"><\/a>/

function anchorFile(file, reanchor) {
  let text = readText(file)
  let lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (reanchor) lines = lines.map((line) => line.replace(ANCHOR_RE, ''))
  for (let index = 0; index < lines.length; index += 1) {
    const expected = index + 1
    const match = ANCHOR_RE.exec(lines[index])
    if (!match) {
      lines[index] = `<a id="L${expected}"></a>${lines[index]}`
      continue
    }
    const number = Number(match[1])
    if (number !== expected) {
      errors.push(`${rel(file)} 第 ${expected} 行的锚点是 L${number}（应为 L${expected}）；如确定没有引用，加 --reanchor 重新编号`)
    }
  }
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return lines.length
}

// ---------------------------------------------------------------- manifest

const sourcesDir = path.join(dir, 'sources', 'normalized')
const wikiDir = path.join(dir, 'wiki')
fs.mkdirSync(sourcesDir, { recursive: true })
fs.mkdirSync(wikiDir, { recursive: true })

const sourceFiles = walk(sourcesDir).filter((file) => file.toLowerCase().endsWith('.md'))
const wikiFiles = walk(wikiDir).filter((file) => file.toLowerCase().endsWith('.md'))

let manifest = {}
const manifestPath = path.join(dir, 'manifest.json')
if (fs.existsSync(manifestPath)) {
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (error) {
    errors.push('manifest.json 不是合法 JSON：' + error.message)
  }
}

const id = String(args.id || manifest.id || manifest.knowledgeBaseId || '').trim()
const name = String(args.name || manifest.name || id || '').trim()
const revision = Number(args.revision || manifest.revision || 1)
if (!id) errors.push('缺少知识包 id：请传 --id（英文/数字/-/_，≤64 字符）')
else if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) errors.push('id 只能包含字母、数字、点、下划线、短横线（≤64 字符）：' + id)
if (!name && id) errors.push('缺少名称：请传 --name')
if (!Number.isInteger(revision) || revision < 1) errors.push('revision 必须是正整数')

const lineCounts = new Map()
for (const file of sourceFiles) {
  try {
    const count = anchorFile(file, Boolean(args.reanchor))
    lineCounts.set(file, count)
  } catch (error) {
    errors.push('处理失败 ' + rel(file) + ': ' + error.message)
  }
}

const sources = sourceFiles.map((file) => {
  const relative = rel(file)
  const stem = path.basename(file, path.extname(file))
  const text = readText(file)
  const existing = Array.isArray(manifest.sources) ? manifest.sources.find((entry) => entry && (entry.normalizedPath === relative || entry.id === stem)) : undefined
  return {
    id: existing && existing.id ? String(existing.id) : stem,
    originalName: (existing && existing.originalName) || titleOf(stripFrontmatter(text)) || stem,
    normalizedPath: relative,
    sizeBytes: fs.statSync(file).size,
  }
})

if (!args.noZip && errors.length === 0) {
  manifest = {
    ...manifest,
    schemaVersion: SCHEMA,
    id,
    name,
    revision,
    description: args.description !== undefined ? String(args.description) : manifest.description || '',
    sources: args.rebuildSources || !Array.isArray(manifest.sources) || manifest.sources.length === 0 ? sources : manifest.sources,
    updatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
} else if (args.noZip && errors.length === 0) {
  manifest = { ...manifest, schemaVersion: manifest.schemaVersion || SCHEMA, id, name, revision, sources: manifest.sources && manifest.sources.length ? manifest.sources : sources }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
}

// ---------------------------------------------------------------- KNOWLEDGE.md

const guidePath = path.join(dir, 'KNOWLEDGE.md')
if (!fs.existsSync(guidePath) && errors.length === 0) {
  const lines = ['# ' + name || id, '', `- 版本：r${revision}`, `- 来源文档：${sources.length} 个`, '']
  const topics = wikiFiles.filter((file) => path.basename(file) !== 'index.md')
  if (topics.length > 0) {
    lines.push('## 主题目录', '')
    for (const file of topics) {
      const relative = rel(file)
      lines.push(`- \`${relative}\`${titleOf(readText(file)) ? ' — ' + titleOf(readText(file)) : ''}`)
    }
    lines.push('')
  }
  lines.push('## 使用说明', '', '检索用 `yonyou_knowledge_search`，精读用 `yonyou_knowledge_read`；引用格式 `source:<id>:L<n>`。', '')
  fs.writeFileSync(guidePath, lines.join('\n'))
}

// ---------------------------------------------------------------- validate

if (errors.length === 0) {
  if (wikiFiles.length === 0) warnings.push('wiki/ 为空：检索只能命中原文，建议补充主题页')
  if (wikiFiles.length > 120) warnings.push(`wiki 页数 ${wikiFiles.length} 超过 120，超出部分不会被检索`)
  if (sourceFiles.length > 40) warnings.push(`原文页数 ${sourceFiles.length} 超过 40，超出部分不会被检索`)

  const sourceIds = new Map(sources.map((source) => [String(source.id), source]))
  const citationRe = /\[source:([A-Za-z0-9._-]+):L(\d+)\]/g
  for (const file of wikiFiles) {
    const text = readText(file)
    const title = titleOf(text)
    if (!title) warnings.push(`${rel(file)} 缺少标题（frontmatter title 或 # 标题）`)
    let match
    let count = 0
    while ((match = citationRe.exec(text)) !== null) {
      count += 1
      const source = sourceIds.get(match[1])
      if (!source) {
        errors.push(`${rel(file)} 引用了不存在的来源 ${match[1]}`)
        continue
      }
      const sourceFile = path.join(dir, source.normalizedPath)
      if (!fs.existsSync(sourceFile)) {
        errors.push(`${rel(file)} 引用的来源文件不存在：${source.normalizedPath}`)
        continue
      }
      const line = Number(match[2])
      const total = lineCounts.get(sourceFile) || 0
      if (line < 1 || line > total) errors.push(`${rel(file)} 引用 ${match[1]}:L${line} 超出原文行数（共 ${total} 行）`)
    }
    if (count === 0) warnings.push(`${rel(file)} 没有 source 引用`)
  }
  for (const file of sourceFiles) {
    if (fs.statSync(file).size > 2 * 1024 * 1024) warnings.push(`${rel(file)} 超过 2MB，可能不会被检索`)
  }
}

// ---------------------------------------------------------------- zip

let zipPath
if (!args.noZip && errors.length === 0) {
  const entries = []
  const pushFile = (file) => {
    entries.push({ name: rel(file), data: fs.readFileSync(file) })
  }
  if (fs.existsSync(manifestPath)) pushFile(manifestPath)
  if (fs.existsSync(guidePath)) pushFile(guidePath)
  for (const file of [...wikiFiles, ...sourceFiles]) pushFile(file)
  if (fs.existsSync(path.join(dir, 'reports'))) for (const file of walk(path.join(dir, 'reports'))) pushFile(file)
  zipPath = args.out ? path.resolve(args.out) : path.join(dir, 'dist', `${id}-r${revision}.zip`)
  fs.mkdirSync(path.dirname(zipPath), { recursive: true })
  fs.writeFileSync(zipPath, zip(entries))
}

console.log(
  JSON.stringify(
    {
      ok: errors.length === 0,
      id,
      name,
      revision,
      dir,
      sources: sources.length,
      wiki: wikiFiles.length,
      zip: zipPath || null,
      warnings,
      errors,
    },
    null,
    2,
  ),
)
process.exit(errors.length === 0 ? 0 : 1)
