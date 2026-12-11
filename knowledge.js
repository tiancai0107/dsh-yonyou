/**
 * dsh-yonyou knowledge — syncs Yonyou cloud knowledge bases (Knowledge Pack V2)
 * into a local content-addressed cache and exposes bounded, evidence-card
 * retrieval tools to the agent.
 *
 * Design notes (reversed from YonyouBridge.exe):
 *  - `GET /api/knowledge-bases/binding-options` lists downloadable bases with the
 *    published `revisionId`, `runtimePackSha256` and `runtimePackBytes`.
 *  - `GET /api/knowledge-bases/{id}/revisions/{rev}/runtime-pack` returns a ZIP
 *    with `manifest.json`, `KNOWLEDGE.md`, `wiki/**` and `sources/normalized/**`.
 *  - Every normalized line carries an `<a id="Ln"></a>` anchor; citations are
 *    `source:<sourceId>:L<n>`. The registry file (BOUND.md) lists only immutable
 *    pack revisions and all paths are relative to it.
 *
 * Sync never downloads everything: it only fetches the bases named in
 * `config.knowledge.bases`. The cache lives under `~/.dsh/yonyou/knowledge/`;
 * exporting BOUND.md into a workspace is opt-in.
 *
 * @module dsh-yonyou/knowledge
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { readJson, writeJson } from './shared.js'
import { textOutput } from './tool-output.js'

const PACK_SCHEMA = 'knowledge-pack/v2'
const MAX_ENTRIES = 5000
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024

// Process-wide sync chain: every knowledge instance shares the same cache
// directory, so concurrent sync() calls used to interleave their registry
// writes and silently drop each other's packs.
let syncChain = Promise.resolve()

function queueSync(task) {
  const run = syncChain.then(task, task)
  syncChain = run.then(() => undefined, () => undefined)
  return run
}

function safeRelative(name) {
  if (!name || name.includes('\u0000')) return undefined
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined
  const parts = normalized.split('/')
  if (parts.some((part) => part === '..' || part === '.' || part === '')) return undefined
  return normalized
}

/** Minimal ZIP reader (stored + deflate) with traversal and size guards. */
export function unzip(buffer) {
  let eocd = -1
  const floor = Math.max(0, buffer.length - 22 - 0xffff)
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('runtime-pack is not a valid ZIP archive')
  const count = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (count > MAX_ENTRIES) throw new Error('runtime-pack has too many entries: ' + count)
  const files = []
  let total = 0
  let declared = 0
  let p = cdOffset
  for (let k = 0; k < count; k += 1) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt ZIP central directory')
    const method = buffer.readUInt16LE(p + 10)
    const compSize = buffer.readUInt32LE(p + 20)
    const uncompSize = buffer.readUInt32LE(p + 24)
    const nameLen = buffer.readUInt16LE(p + 28)
    const extraLen = buffer.readUInt16LE(p + 30)
    const commentLen = buffer.readUInt16LE(p + 32)
    const localOffset = buffer.readUInt32LE(p + 42)
    const rawName = buffer.slice(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (rawName.endsWith('/')) continue
    const name = safeRelative(rawName)
    if (!name) throw new Error('runtime-pack contains an unsafe path: ' + rawName)
    // Reject a lying/absurd central directory before allocating anything: the
    // decompressor cap below only protects entries whose header is believable.
    if (compSize > MAX_FILE_BYTES || uncompSize > MAX_FILE_BYTES) {
      throw new Error('runtime-pack entry declares an oversized file: ' + name)
    }
    declared += uncompSize
    if (declared > MAX_TOTAL_BYTES) throw new Error('runtime-pack declares an expanded size beyond the limit')
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('corrupt ZIP local header for ' + name)
    }
    const lNameLen = buffer.readUInt16LE(localOffset + 26)
    const lExtraLen = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + lNameLen + lExtraLen
    if (start + compSize > buffer.length) throw new Error('truncated ZIP entry ' + name)
    const raw = buffer.subarray(start, start + compSize)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) {
      const maxOutputLength = Math.min(Math.max(uncompSize, 1024), MAX_FILE_BYTES)
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength })
      } catch (error) {
        if (error && error.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('runtime-pack entry too large: ' + name)
        throw error
      }
    } else throw new Error('unsupported ZIP compression method ' + method + ' for ' + name)
    if (data.length > MAX_FILE_BYTES) throw new Error('runtime-pack entry too large: ' + name)
    total += data.length
    if (total > MAX_TOTAL_BYTES) throw new Error('runtime-pack expands beyond the size limit')
    files.push({ name, data })
  }
  return files
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function walkMarkdown(root, out, depth = 0) {
  if (depth > 8 || out.length > 4000) return out
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length > 4000) break
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) walkMarkdown(full, out, depth + 1)
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
  }
  return out
}

function frontmatterTitle(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.slice(0, 4000))
  if (!match) return undefined
  const title = /(?:^|\n)title:\s*"?([^"\n]+)"?/.exec(match[1])
  return title ? title[1].trim() : undefined
}

function anchorAt(lines, index) {
  for (let i = index; i >= Math.max(0, index - 6); i -= 1) {
    const match = /<a id="L(\d+)"><\/a>/.exec(lines[i])
    if (match) return Number(match[1])
  }
  return undefined
}

function stripAnchors(text) {
  return text.replace(/<a id="L\d+"><\/a>/g, '')
}

function clip(text, max = 320) {
  const flat = stripAnchors(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/** Normalize one workspace directory for binding keys. */
export function normalizeWorkspace(input) {
  if (typeof input !== 'string' || input.trim() === '') return undefined
  try {
    return path.resolve(input.trim())
  } catch {
    return undefined
  }
}

/** Stable binding key: Windows paths are case-insensitive. */
export function workspaceKey(workspace) {
  const normalized = String(workspace).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Short binding-set fingerprint (order-insensitive). */
export function bindingFingerprint(bases) {
  const ids = [...new Set((bases || []).map(String))].sort()
  return crypto.createHash('sha1').update(ids.join(',')).digest('hex').slice(0, 16)
}

/**
 * Match a manifest `normalizedPath` against a pack-relative file path.
 * Exact or path-boundary suffix only, so `notes.md` never matches `xnotes.md`.
 */
function matchesNormalizedPath(relative, normalizedPath) {
  if (!normalizedPath) return false
  const probe = String(normalizedPath).replace(/\\/g, '/').replace(/^\.?\//, '')
  if (!probe) return false
  if (process.platform !== 'win32') return relative === probe || relative.endsWith('/' + probe)
  const target = relative.toLowerCase()
  const lowerProbe = probe.toLowerCase()
  return target === lowerProbe || target.endsWith('/' + lowerProbe)
}

/** Resolve the current workspace from tool args or the agent session header. */
export function resolveWorkspace(args, exec) {
  const candidates = [
    args && args.workspace,
    exec && exec.cwd,
    exec && exec.agent && exec.agent.cwd,
    exec && exec.agent && exec.agent.session && exec.agent.session.header && exec.agent.session.header.cwd,
    exec && exec.agent && exec.agent.session && exec.agent.session.meta && exec.agent.session.meta.cwd,
    exec && exec.session && exec.session.header && exec.session.header.cwd,
  ]
  for (const candidate of candidates) {
    const normalized = normalizeWorkspace(candidate)
    if (normalized) return normalized
  }
  return undefined
}

export function createKnowledge({ session, dataDir, config = {}, log = () => {} }) {
  const root = path.join(dataDir, 'knowledge')
  const packsDir = path.join(root, 'packs')
  const registryPath = path.join(root, 'registry.json')
  const boundPath = path.join(root, 'BOUND.md')
  const bases = Array.isArray(config.bases) ? config.bases : []
  const maxPacks = Number(config.maxPacks) > 0 ? Number(config.maxPacks) : 5

  function bindingsPath() {
    return path.join(root, 'bindings.json')
  }

  function loadBindings() {
    const data = readJson(bindingsPath())
    if (!data || typeof data !== 'object' || !data.workspaces || typeof data.workspaces !== 'object') {
      return { version: 1, workspaces: {} }
    }
    return data
  }

  function saveBindings(data) {
    writeJson(bindingsPath(), data)
  }

  function bindingFor(workspace) {
    if (!workspace) return undefined
    const data = loadBindings()
    return data.workspaces[workspaceKey(workspace)]
  }

  function isEnabled(workspace) {
    const entry = bindingFor(workspace)
    return entry ? entry.enabled !== false : true
  }

  function setEnabled(workspace, enabled) {
    if (!workspace) throw new Error('workspace required')
    const data = loadBindings()
    const key = workspaceKey(workspace)
    const entry = data.workspaces[key] || { workspace, bases: [], fingerprint: bindingFingerprint([]), updatedAt: new Date().toISOString() }
    entry.workspace = workspace
    entry.enabled = enabled !== false
    entry.updatedAt = new Date().toISOString()
    data.workspaces[key] = entry
    saveBindings(data)
    return entry
  }

  async function liveFingerprint(entry) {
    try {
      const options = await bindingOptions()
      const map = new Map(options.map((option) => [String(option.knowledgeBaseId ?? option.id), option]))
      const parts = []
      for (const id of entry.bases || []) {
        const option = map.get(String(id))
        if (!option) return 'missing'
        parts.push(`${id}@${option.revisionId ?? ''}`)
      }
      return bindingFingerprint(parts)
    } catch {
      return entry.fingerprint
    }
  }

  async function workspaceState(workspace) {
    const entry = bindingFor(workspace)
    if (!entry) {
      return { workspace: workspace || null, enabled: true, binding: null, current: false, liveFingerprint: null }
    }
    const live = await liveFingerprint(entry)
    return {
      workspace: workspace || null,
      enabled: entry.enabled !== false,
      binding: entry,
      current: live === entry.syncedFingerprint,
      liveFingerprint: live,
    }
  }

  function registry() {
    const data = readJson(registryPath)
    if (!data || typeof data !== 'object' || !data.packs || typeof data.packs !== 'object') {
      return { schemaVersion: 1, packs: {} }
    }
    return data
  }

  function saveRegistry(data) {
    writeJson(registryPath, data)
  }

  function writeBound(data) {
    const packs = Object.values(data.packs || {})
    const lines = [
      '# 已绑定知识库',
      '',
      '只允许读取下面列出的不可变版本。按各包元数据选包后直接检索；需要包级导览时再读该包的 `KNOWLEDGE.md`。',
      '本文件内所有路径均相对本文件所在目录。',
      '',
    ]
    for (const pack of packs) {
      lines.push('## ' + (pack.name || pack.baseId))
      lines.push('')
      lines.push('- 路径：' + pack.dir)
      if (pack.description) lines.push('- 描述：' + pack.description)
      lines.push('- 版本：revision ' + pack.revision + '（sha256:' + String(pack.sha256 || '').slice(0, 12) + '…）')
      if (Array.isArray(pack.sources) && pack.sources.length > 0) {
        lines.push('- 来源文档：' + pack.sources.map((s) => `${s.id} → ${s.originalName || s.normalizedPath || ''}`).join('；'))
      }
      lines.push('')
    }
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(boundPath, lines.join('\n'), { mode: 0o600 })
  }

  function localPacks() {
    const data = registry()
    return Object.entries(data.packs)
      .filter(([, pack]) => pack && pack.local)
      .map(([dirName, pack]) => ({ dirName, ...pack }))
  }

  function localOptions() {
    return localPacks().map((pack) => ({
      knowledgeBaseId: pack.baseId,
      id: pack.baseId,
      name: pack.name,
      description: pack.description || '',
      scope: pack.scope || 'local',
      revision: pack.revision,
      revisionId: pack.revisionId,
      runtimePackBytes: pack.bytes,
      runtimePackSha256: pack.sha256,
      local: true,
    }))
  }

  async function bindingOptions() {
    let remote = []
    try {
      const options = await session.apiJson('/api/knowledge-bases/binding-options')
      remote = Array.isArray(options) ? options : []
    } catch (error) {
      log('binding options unavailable: ' + error.message)
      remote = []
    }
    return [...remote, ...localOptions()]
  }

  function selectorMatches(entry, selector) {
    return (
      String(entry.knowledgeBaseId) === String(selector) ||
      String(entry.id) === String(selector) ||
      entry.name === selector ||
      entry.knowledgeBaseName === selector
    )
  }

  async function syncOne(option) {
    const baseId = option.knowledgeBaseId ?? option.id
    const revisionId = option.revisionId
    if (option.local) {
      const dirName = `${baseId}@${revisionId}`
      if (!fs.existsSync(path.join(packsDir, dirName))) throw new Error('本地知识包文件缺失：' + dirName + '（请重新导入）')
      return { status: 'cached', dir: dirName, name: option.name, local: true }
    }
    if (!baseId || !revisionId) throw new Error('binding option has no downloadable revision')
    const dirName = `${baseId}@${revisionId}`
    const dest = path.join(packsDir, dirName)
    const data = registry()
    const existing = data.packs[dirName]
    if (existing && existing.sha256 === option.runtimePackSha256 && fs.existsSync(dest)) {
      return { status: 'cached', dir: dirName, name: option.name }
    }
    // auth.apiBuffer() has no byte cap of its own (not changed by this task):
    // reject an absurd advertised size before downloading, and double-check the
    // real size after, so a hostile/incorrect binding-options row cannot stream
    // an unbounded body into memory.
    const declaredBytes = Number(option.runtimePackBytes)
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_TOTAL_BYTES) {
      throw new Error('runtime-pack exceeds the download limit: ' + declaredBytes + ' bytes')
    }
    const packPath = `/api/knowledge-bases/${encodeURIComponent(baseId)}/revisions/${encodeURIComponent(revisionId)}/runtime-pack`
    const buffer = await session.apiBuffer(packPath)
    if (buffer.length > MAX_TOTAL_BYTES) {
      throw new Error('runtime-pack exceeds the download limit: ' + buffer.length + ' bytes')
    }
    if (option.runtimePackBytes && buffer.length !== Number(option.runtimePackBytes)) {
      throw new Error(`runtime-pack size mismatch: expected ${option.runtimePackBytes}, got ${buffer.length}`)
    }
    const digest = sha256(buffer)
    if (option.runtimePackSha256 && digest !== option.runtimePackSha256) {
      throw new Error('runtime-pack sha256 mismatch for ' + dirName)
    }
    const files = unzip(buffer)
    const manifestFile = files.find((file) => file.name === 'manifest.json')
    let manifest = {}
    if (manifestFile) {
      try {
        manifest = JSON.parse(manifestFile.data.toString('utf8'))
      } catch {
        manifest = {}
      }
      if (manifest.schemaVersion && manifest.schemaVersion !== PACK_SCHEMA) {
        log('knowledge pack ' + dirName + ' uses schema ' + manifest.schemaVersion)
      }
    }
    const temp = dest + '.tmp-' + process.pid + '-' + crypto.randomUUID()
    let moved = false
    try {
      fs.rmSync(temp, { recursive: true, force: true })
      fs.mkdirSync(temp, { recursive: true })
      for (const file of files) {
        const target = path.join(temp, file.name)
        const relative = path.relative(temp, target)
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('unsafe pack path: ' + file.name)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, file.data)
      }
      fs.rmSync(dest, { recursive: true, force: true })
      fs.mkdirSync(packsDir, { recursive: true })
      fs.renameSync(temp, dest)
      moved = true
    } finally {
      if (!moved) fs.rmSync(temp, { recursive: true, force: true })
    }
    const sources = Array.isArray(manifest.sources)
      ? manifest.sources.map((source) => ({
          id: source.id,
          originalName: source.originalName,
          normalizedPath: source.normalizedPath,
          sizeBytes: source.sizeBytes,
        }))
      : []
    // Re-read the registry right before writing so a concurrent writer's entry
    // (import-local, another sync) is merged instead of overwritten by the
    // snapshot taken at the top of this function.
    const current = registry()
    current.packs[dirName] = {
      baseId,
      revisionId,
      revision: manifest.revision ?? option.revision,
      name: option.name || option.knowledgeBaseName || String(baseId),
      description: option.description || '',
      scope: option.scope || '',
      sha256: digest,
      bytes: buffer.length,
      dir: path.posix.join('packs', dirName),
      sources,
      syncedAt: new Date().toISOString(),
    }
    saveRegistry(current)
    writeBound(current)
    return { status: 'synced', dir: dirName, name: current.packs[dirName].name, sources: sources.length }
  }

  async function sync(selector) {
    return queueSync(() => syncOnce(selector))
  }

  async function syncOnce(selector) {
    const targets = selector !== undefined && selector !== null && selector !== '' ? [selector] : bases
    if (!Array.isArray(targets) || targets.length === 0) {
      return { synced: [], skipped: [], message: '未配置 knowledge.bases；请先在插件配置里填写知识库 id 或名称，再调用同步。' }
    }
    const options = await bindingOptions()
    const limited = targets.slice(0, maxPacks)
    const results = targets.slice(maxPacks).map((target) => ({
      target,
      skipped: true,
      reason: `超出 maxPacks=${maxPacks} 上限，未同步；请调大 knowledge.maxPacks 或分批调用`,
    }))
    for (const target of limited) {
      const option = options.find((entry) => selectorMatches(entry, target))
      if (!option) {
        results.push({ target, error: '未找到该知识库（可能无权限或未发布）' })
        continue
      }
      try {
        results.push({ target, ...(await syncOne(option)) })
      } catch (error) {
        results.push({ target, error: error.message })
      }
    }
    return {
      synced: results.filter((item) => item.status === 'synced'),
      cached: results.filter((item) => item.status === 'cached'),
      errors: results.filter((item) => item.error),
      skipped: results.filter((item) => item.skipped),
      results,
    }
  }

  function selectPacks(selector) {
    const data = registry()
    const all = Object.entries(data.packs).map(([dirName, pack]) => ({ dirName, ...pack }))
    if (!selector) return all
    return all.filter(
      (pack) =>
        pack.dirName === selector ||
        String(pack.baseId) === String(selector) ||
        pack.name === selector ||
        `${pack.baseId}@${pack.revisionId}` === selector,
    )
  }

  function packRoot(pack) {
    return path.join(root, pack.dir)
  }

  function formatList(workspace) {
    const all = selectPacks()
    const binding = bindingFor(workspace)
    const enabled = binding ? binding.enabled !== false : true
    const bound = binding && Array.isArray(binding.bases) ? new Set(binding.bases.map(String)) : undefined
    if (all.length === 0) {
      return (
        '尚未同步任何知识库。' +
        (bases.length > 0 ? '全局配置：' + bases.join('、') + '；调用 yonyou_knowledge_sync 同步。' : '') +
        (workspace ? `\n当前工作区：${workspace}（未绑定）` : '') +
        '\n可用 yonyou_knowledge_options 查看账号下可选的知识库，再用 yonyou_knowledge_bind 绑定到工作区。'
      )
    }
    const lines = ['## 已同步知识库（' + all.length + '）', '']
    for (const pack of all) {
      const mark = bound ? (bound.has(String(pack.baseId)) ? '✓ 已绑定 · ' : '') : ''
      lines.push(`- **${pack.name}**（${pack.baseId}@${pack.revisionId}）${mark}来源 ${pack.sources?.length || 0} 份，${(pack.bytes / 1024).toFixed(0)} KB，${pack.dir}`)
      if (pack.description) lines.push('  - ' + pack.description)
    }
    if (workspace) {
      lines.push('', '## 当前工作区', '', `- 路径：${workspace}`)
      if (binding) {
        const revisions = binding.revisions || {}
        const names = (binding.bases || []).map((id) => {
          const name = (all.find((pack) => String(pack.baseId) === String(id)) || {}).name || id
          return revisions[String(id)] ? `${name} v${revisions[String(id)]}` : name
        })
        lines.push(`- 启用：${enabled ? '是' : '否（该工作区已禁用用友交付）'}`)
        lines.push(`- 绑定：${names.join('、') || '（空）'}`)
        lines.push(`- 绑定指纹：${binding.fingerprint}`)
        lines.push(`- 同步状态：${binding.fingerprint === binding.syncedFingerprint ? '已同步' : '待同步（绑定已变化，请重新 yonyou_knowledge_bind 或 yonyou_knowledge_sync）'}`)
        lines.push(`- 更新时间：${binding.updatedAt}`)
      } else {
        lines.push('- 绑定：未绑定')
      }
    }
    lines.push('', '注册表：`' + boundPath + '`', '绑定表：`' + bindingsPath() + '`')
    return lines.join('\n')
  }

  function packTermVariants(query) {
    const terms = query.trim().split(/\s+/).filter(Boolean)
    if (terms.length > 1) return { mode: 'terms', terms }
    const single = terms[0] || ''
    if (single.length >= 6 && /[\u4e00-\u9fff]/.test(single)) {
      const chunks = []
      for (let i = 0; i + 2 <= single.length && chunks.length < 8; i += 2) chunks.push(single.slice(i, i + 2))
      return { mode: 'chunks', terms: [single, ...chunks] }
    }
    return { mode: 'literal', terms: single ? [single] : [] }
  }

  function formatCards(cards, budget) {
    if (cards.length === 0) return '未找到匹配证据。请换更具体的词（数字、编号、专名优先），或先同步对应知识库。'
    const lines = ['## 证据卡（' + cards.length + '）', '']
    if (budget) lines.push('> ' + budget, '')
    cards.forEach((card, index) => {
      lines.push(`### ${index + 1}. ${card.title || card.path}`)
      lines.push('')
      lines.push(`- 知识库：${card.packName}（${card.pack}）`)
      lines.push(`- 位置：${card.path}:${card.line}${card.anchor ? `（锚点 L${card.anchor}）` : ''}`)
      lines.push(`- 摘录：${card.snippet}`)
      const citations = [...new Set(card.citations || [])]
      if (citations.length > 0) lines.push(`- 可引用：${citations.map((c) => '`' + c + '`').join('、')}`)
      lines.push('')
    })
    lines.push('引用格式：`source:<来源id>:L<锚点行>`；锚点以摘录中 `<a id="Ln">` 或页面内 `[source:...]` 为准。')

    const rows = new Map()
    for (const card of cards) {
      for (const citation of card.citations || []) {
        const match = /^source:([A-Za-z0-9_-]+):L(\d+)$/.exec(citation)
        if (!match || rows.has(citation)) continue
        const source = (card.packSources || []).find((entry) => String(entry.id) === match[1])
        rows.set(citation, { citation, doc: source ? source.originalName || source.normalizedPath : '', line: match[2] })
      }
    }
    if (rows.size > 0) {
      lines.push('', '## 来源对照（回答时请附上）', '', '| 引用 | 文档 | 行 |', '|------|------|----|')
      for (const row of rows.values()) lines.push(`| ${row.citation} | ${row.doc || '—'} | ${row.line} |`)
    }
    return lines.join('\n')
  }

  function search(query, options = {}) {
    if (typeof query !== 'string' || query.trim() === '') return '查询词不能为空。'
    const workspace = options.workspace
    // Even an explicit `pack` must respect the workspace kill switch.
    if (workspace && !isEnabled(workspace)) {
      return '该工作区已在「用友交付」设置中禁用，知识检索不可用。'
    }
    let packs = selectPacks(options.pack)
    if (!options.pack && workspace) {
      const binding = bindingFor(workspace)
      const ids = binding && Array.isArray(binding.bases) ? binding.bases.map(String) : []
      if (ids.length === 0) {
        return '当前工作区尚未绑定知识库：请先用 yonyou_knowledge_bind 绑定（可用 yonyou_knowledge_options 查看可选知识库），或显式传 pack 检索指定包。'
      }
      const bound = new Set(ids)
      packs = packs.filter((pack) => bound.has(String(pack.baseId)))
      if (packs.length === 0) {
        return '当前工作区绑定的知识库尚未同步：请调用 yonyou_knowledge_sync 后再检索。'
      }
    }
    if (packs.length === 0) return '没有可检索的知识库：请先同步（yonyou_knowledge_sync）或检查 pack 参数。'
    const limit = Math.min(Math.max(Number(options.limit) || 5, 1), 10)
    const { mode, terms } = packTermVariants(query)
    const lower = terms.map((term) => term.toLowerCase())
    const fullQuery = query.trim().toLowerCase()
    const candidates = []

    const scan = (kind, maxFiles) => {
      let remaining = maxFiles
      let packsScanned = 0
      let filesScanned = 0
      for (let packIndex = 0; packIndex < packs.length; packIndex += 1) {
        if (remaining <= 0 || candidates.length >= limit * 6) break
        const pack = packs[packIndex]
        packsScanned += 1
        // Split the remaining file budget across the packs not yet scanned, so
        // the first pack cannot consume the allowance of every later one.
        const allowance = Math.max(1, Math.floor(remaining / (packs.length - packIndex)))
        let used = 0
        const base = packRoot(pack)
        const searchRoot = kind === 'wiki' ? path.join(base, 'wiki') : path.join(base, 'sources', 'normalized')
        const files = walkMarkdown(searchRoot, [])
        for (const file of files) {
          if (remaining <= 0 || used >= allowance || candidates.length >= limit * 6) break
          remaining -= 1
          used += 1
          filesScanned += 1
          const relative = path.relative(base, file).replace(/\\/g, '/')
          if (relative.endsWith('index.md')) continue
          let text
          try {
            const stat = fs.statSync(file)
            if (stat.size > 2 * 1024 * 1024) continue
            text = fs.readFileSync(file, 'utf8')
          } catch {
            continue
          }
          const lines = text.split(/\r?\n/)
          const title = frontmatterTitle(text)
          let best
          for (let index = 0; index < lines.length; index += 1) {
            const lineLower = lines[index].toLowerCase()
            let hits = 0
            for (const term of lower) if (lineLower.includes(term)) hits += 1
            if (hits === 0) continue
            const exact = lineLower.includes(fullQuery) ? 1 : 0
            const linksOnly = /^\s*[-*]?\s*(\[\[[^\]]+\]\]\s*)+$/.test(lines[index]) ? 1 : 0
            const nearCitation = /\[source:[^\]]+\]/.test(lines.slice(Math.max(0, index - 3), index + 4).join(' ')) ? 1 : 0
            const titleHit = title && String(title).toLowerCase().includes(fullQuery) ? 1 : 0
            if (linksOnly > 0 && hits < 2) continue
            const score = exact * 6 + hits * 2 + nearCitation * 3 + titleHit * 8 - linksOnly * 20
            if (!best || score > best.score) best = { index, score }
          }
          if (!best || best.score <= 0) continue
          const sourceId = (pack.sources || []).find((source) => matchesNormalizedPath(relative, source.normalizedPath))?.id
          const anchor = relative.startsWith('sources/') ? anchorAt(lines, best.index) : undefined
          let contentIndex = best.index
          if (/^\s*#{1,6}\s/.test(lines[contentIndex])) {
            for (let probe = contentIndex + 1; probe < lines.length && probe < contentIndex + 8; probe += 1) {
              if (lines[probe].trim()) {
                contentIndex = probe
                break
              }
            }
          }
          const snippet = clip(
            [lines[contentIndex - 1], lines[contentIndex], lines[contentIndex + 1]].filter((line) => line !== undefined).join(' '),
          )
          const nearby = lines.slice(Math.max(0, best.index - 6), Math.min(lines.length, best.index + 8)).join('\n')
          const citations = [...nearby.matchAll(/\[source:([A-Za-z0-9_-]+):L(\d+)\]/g)].slice(0, 3).map((m) => `source:${m[1]}:L${m[2]}`)
          // Never fabricate `source:source:L…`: without a real source id the anchor is uncitable.
          if (anchor && sourceId) citations.unshift(`source:${sourceId}:L${anchor}`)
          candidates.push({
            score: best.score,
            packName: pack.name,
            pack: `${pack.baseId}@${pack.revisionId}`,
            packSources: pack.sources || [],
            path: relative,
            line: best.index + 1,
            anchor,
            title,
            snippet,
            citations,
          })
        }
      }
      return { packs: packsScanned, files: filesScanned }
    }

    const pick = () => {
      const sorted = [...candidates].sort((a, b) => b.score - a.score)
      const cards = []
      const seen = new Set()
      for (const card of sorted) {
        if (cards.length >= limit) break
        const key = card.pack + ':' + card.path
        if (seen.has(key)) continue
        seen.add(key)
        const copy = { ...card }
        delete copy.score
        cards.push(copy)
      }
      return cards
    }

    const wikiStats = scan('wiki', 120)
    let cards = pick()
    let usedSource = false
    let sourceStats
    if (cards.length < limit) {
      sourceStats = scan('source', 40)
      cards = pick()
      usedSource = true
    }
    const budget = `检索预算：wiki 扫描 ${wikiStats.packs} 个包、${wikiStats.files} 个文件（上限 120）；原文${
      usedSource ? ` 扫描 ${sourceStats.packs} 个包、${sourceStats.files} 个文件（上限 40）` : '未展开'
    }；证据卡 ${cards.length} 张（上限 ${limit}）。`
    return formatCards(cards, budget)
  }

  function read(options = {}) {
    // Internal, non-schema workspace handle passed by the tool entrypoint.
    if (options.workspace && !isEnabled(options.workspace)) {
      return '该工作区已在「用友交付」设置中禁用，知识检索不可用。'
    }
    const packs = selectPacks(options.pack)
    if (packs.length === 0) return '没有可读取的知识库：请先同步或检查 pack 参数。'
    const pack = packs[0]
    const relative = safeRelative(String(options.path || ''))
    if (!relative) return 'path 必须是知识包内的相对路径（例如 wiki/topics/xxx.md）。'
    const file = path.join(packRoot(pack), relative)
    const base = packRoot(pack)
    if (!file.startsWith(base + path.sep)) return '拒绝读取知识包之外的路径。'
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return '文件不存在：' + relative
    }
    const lines = text.split(/\r?\n/)
    const rawAnchor = options.anchor !== undefined && options.anchor !== null ? String(options.anchor).replace(/^L/i, '').trim() : ''
    const anchor = rawAnchor === '' ? undefined : Number(rawAnchor)
    let start = 0
    if (rawAnchor !== '') {
      if (!Number.isInteger(anchor) || anchor <= 0) {
        return `anchor 无效：${options.anchor}。请传正整数行锚点（例如 anchor=613 或 anchor=L613），或改用 offset 参数。`
      }
      if (anchor > lines.length) {
        return `anchor L${anchor} 超出该文件行数范围（共 ${lines.length} 行）。请改用 offset 按行号读取，或先用 yonyou_knowledge_search 确认锚点。`
      }
      const found = lines.findIndex((line) => line.includes(`<a id="L${anchor}"></a>`))
      if (found < 0) {
        return `anchor L${anchor} 在该文件中未找到（共 ${lines.length} 行）。请先用 yonyou_knowledge_search 确认可用锚点，或改用 offset 按行号读取。`
      }
      start = found
    } else if (Number(options.offset) > 0) {
      start = Math.min(Number(options.offset) - 1, Math.max(0, lines.length - 1))
    }
    const limit = Math.min(Math.max(Number(options.limit) || 40, 1), 200)
    const slice = lines.slice(start, start + limit)
    let chars = 0
    const rendered = []
    for (let index = 0; index < slice.length; index += 1) {
      const lineNo = start + index + 1
      const line = slice[index]
      chars += line.length
      if (chars > 12000) break
      const anchorMatch = /<a id="L(\d+)"><\/a>/.exec(line)
      rendered.push(`${anchorMatch ? 'L' + anchorMatch[1] : lineNo}: ${stripAnchors(line)}`)
    }
    return [
      `## ${pack.name} — ${relative}`,
      '',
      `- 包：${pack.baseId}@${pack.revisionId}`,
      `- 行：${start + 1}-${start + rendered.length}（共 ${lines.length} 行）`,
      '',
      '```',
      ...rendered,
      '```',
    ].join('\n')
  }

  function exportWorkspace(workspaceRoot) {
    const data = registry()
    const packs = Object.values(data.packs || {})
    if (packs.length === 0) return '没有可导出的知识库。'
    if (!workspaceRoot) throw new Error('workspaceRoot required')
    const target = path.join(workspaceRoot, '.delivery', 'knowledge')
    fs.mkdirSync(target, { recursive: true })
    const lines = [
      '# 已绑定知识库',
      '',
      '只允许读取下面列出的不可变版本。本文件内的路径为绝对路径（知识包缓存在插件目录）。',
      '',
    ]
    for (const pack of packs) {
      lines.push('## ' + pack.name)
      lines.push('')
      lines.push('- 路径：' + path.join(root, pack.dir))
      if (pack.description) lines.push('- 描述：' + pack.description)
      lines.push('- 版本：revision ' + pack.revision)
      lines.push('')
    }
    fs.writeFileSync(path.join(target, 'BOUND.md'), lines.join('\n'))
    return '已写入 ' + path.join(target, 'BOUND.md')
  }

  async function optionsData(workspace) {
    const list = await bindingOptions()
    const data = registry()
    const synced = new Map()
    for (const pack of Object.values(data.packs || {})) synced.set(String(pack.baseId), String(pack.revisionId))
    const binding = bindingFor(workspace)
    const bound = binding && Array.isArray(binding.bases) ? new Set(binding.bases.map(String)) : new Set()
    const live = binding ? await liveFingerprint(binding) : null
    return {
      workspace: workspace || null,
      enabled: binding ? binding.enabled !== false : true,
      binding: binding || null,
      stale: binding ? live !== binding.syncedFingerprint : false,
      liveFingerprint: live,
      options: list.map((option) => {
        const id = String(option.knowledgeBaseId ?? option.id)
        return {
          id,
          name: option.name || option.knowledgeBaseName || id,
          description: option.description || '',
          scope: option.scope || '',
          revisionId: option.revisionId ?? null,
          revision: option.revision ?? null,
          bytes: option.runtimePackBytes ?? null,
          sha256: option.runtimePackSha256 || null,
          synced: synced.get(id) === String(option.revisionId),
          bound: bound.has(id),
          local: Boolean(option.local),
        }
      }),
    }
  }

  async function options(workspace) {
    const data = await optionsData(workspace)
    if (data.options.length === 0) return '账号下没有可选的知识库（或没有发布版本）。'
    const lines = ['## 可选知识库（' + data.options.length + '）', '']
    if (workspace) lines.push(`当前工作区：${workspace}${data.binding ? `（已绑定 ${data.binding.bases.join('、') || '空'}）` : '（未绑定）'}`, '')
    lines.push('| id | 名称 | 范围 | revision | 大小 | 已同步 | 已绑定 |')
    lines.push('|----|------|------|----------|------|--------|--------|')
    for (const option of data.options.slice(0, 50)) {
      const size = option.bytes ? (option.bytes / 1024).toFixed(0) + ' KB' : '-'
      lines.push(`| ${option.id} | ${option.name} | ${option.scope} | ${option.revision ?? option.revisionId ?? ''} | ${size} | ${option.synced ? '✓' : ''} | ${option.bound ? '✓' : ''} |`)
    }
    if (data.options.length > 50) lines.push('', `（其余 ${data.options.length - 50} 个未显示）`)
    lines.push('', '绑定：`yonyou_knowledge_bind`（bases 填 id 或名称，workspace 省略时用当前会话工作区）。')
    return lines.join('\n')
  }

  async function bindData(workspace, selectors, settings = {}) {
    const normalizedSelectors = (Array.isArray(selectors) ? selectors : String(selectors ?? '').split(/[,，\s]+/)).map((item) => String(item).trim()).filter(Boolean)
    if (!workspace) throw new Error('无法确定工作区：请显式传 workspace（工作区绝对路径）')
    const list = await bindingOptions()
    const resolved = []
    const unknown = []
    for (const selector of normalizedSelectors) {
      const option = list.find(
        (entry) =>
          String(entry.knowledgeBaseId ?? entry.id) === selector ||
          entry.name === selector ||
          entry.knowledgeBaseName === selector,
      )
      if (option) resolved.push(option)
      else unknown.push(selector)
    }
    const bases = [...new Set(resolved.map((option) => String(option.knowledgeBaseId ?? option.id)))]
    const revisions = {}
    for (const option of resolved) revisions[String(option.knowledgeBaseId ?? option.id)] = String(option.revisionId ?? '')
    const data = loadBindings()
    const key = workspaceKey(workspace)
    const fingerprint = bindingFingerprint(resolved.map((option) => `${option.knowledgeBaseId ?? option.id}@${option.revisionId ?? ''}`))
    data.workspaces[key] = {
      workspace,
      bases,
      revisions,
      enabled: data.workspaces[key]?.enabled !== false,
      fingerprint,
      syncedFingerprint: data.workspaces[key]?.syncedFingerprint === fingerprint ? fingerprint : data.workspaces[key]?.syncedFingerprint,
      updatedAt: new Date().toISOString(),
    }
    saveBindings(data)
    const report = { workspace, bases, fingerprint, unknown, synced: [], cached: [], errors: [] }
    if (settings.sync !== false) {
      for (const option of resolved) {
        try {
          const result = await queueSync(() => syncOne(option))
          if (result.status === 'synced') report.synced.push(result)
          else report.cached.push(result)
        } catch (error) {
          report.errors.push({ base: option.knowledgeBaseId ?? option.id, error: error.message })
        }
      }
      const current = loadBindings()
      const entry = current.workspaces[key]
      if (entry && report.errors.length === 0) {
        entry.syncedFingerprint = fingerprint
        entry.syncedAt = new Date().toISOString()
        saveBindings(current)
      }
    }
    return report
  }

  async function bind(workspace, selectors, settings = {}) {
    const report = await bindData(workspace, selectors, settings)
    const lines = ['## 知识绑定', '', `- 工作区：${report.workspace}`, `- 绑定：${report.bases.join('、') || '（空）'}`, `- 指纹：${report.fingerprint}`]
    if (report.unknown.length > 0) lines.push(`- 未识别：${report.unknown.join('、')}`)
    if (settings.sync !== false) {
      lines.push(`- 新同步：${report.synced.length}；已缓存：${report.cached.length}；失败：${report.errors.length}`)
      for (const error of report.errors) lines.push(`  - ${error.base}: ${error.error}`)
    }
    return lines.join('\n')
  }

  function bindingStatus(workspace) {
    const binding = bindingFor(workspace)
    if (!binding) return { workspace: workspace || null, binding: null }
    return {
      workspace: binding.workspace || workspace || null,
      binding,
      current: binding.fingerprint === binding.syncedFingerprint,
    }
  }

  function bindings() {
    const data = loadBindings()
    return Object.values(data.workspaces || {})
  }

  /**
   * Import a locally built Knowledge Pack (ZIP). Files are written under
   * packs/<id>@<revision>/ and registered as a local pack so it can be bound
   * to any workspace without the platform.
   */
  function importLocalPack(buffer, options = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('知识包为空')
    const files = unzip(buffer)
      .map((file) => ({ name: String(file.name).replace(/\\/g, '/').replace(/^\.\//, ''), data: file.data }))
      .filter((file) => file.name && !file.name.endsWith('/'))
    if (files.length === 0) throw new Error('知识包为空')
    const manifestEntry = files.find((file) => file.name === 'manifest.json') || files.find((file) => /^[^/]+\/manifest\.json$/.test(file.name))
    if (!manifestEntry) throw new Error('知识包缺少 manifest.json')
    const prefix = manifestEntry.name === 'manifest.json' ? '' : manifestEntry.name.slice(0, manifestEntry.name.length - 'manifest.json'.length)
    const entries = prefix ? files.filter((file) => file.name.startsWith(prefix)).map((file) => ({ ...file, name: file.name.slice(prefix.length) })) : files
    let manifest
    try {
      manifest = JSON.parse(manifestEntry.data.toString('utf8'))
    } catch (error) {
      throw new Error('manifest.json 不是合法 JSON：' + error.message)
    }
    const id = String(options.id || manifest.id || manifest.knowledgeBaseId || '').trim()
    if (!id) throw new Error('manifest.json 缺少 id')
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error('id 只能包含字母、数字、点、下划线、短横线（≤64 字符）')
    const revision = Number(options.revision || manifest.revision || 1)
    if (!Number.isInteger(revision) || revision < 1) throw new Error('revision 必须是正整数')
    const name = String(options.name || manifest.name || id)
    const dirName = id + '@' + revision
    const dest = path.join(packsDir, dirName)
    const exists = fs.existsSync(dest)
    if (exists && !options.overwrite) throw new Error('该版本已存在：' + dirName + '（勾选覆盖可重新导入）')
    const temp = dest + '.tmp-' + process.pid + '-' + crypto.randomUUID()
    let moved = false
    try {
      fs.rmSync(temp, { recursive: true, force: true })
      fs.mkdirSync(temp, { recursive: true })
      for (const file of entries) {
        const target = path.join(temp, file.name)
        const relative = path.relative(temp, target)
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('知识包含有非法路径：' + file.name)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, file.data)
      }
      const warnings = []
      const sourceFiles = entries.filter((file) => file.name.startsWith('sources/normalized/') && file.name.endsWith('.md'))
      const wikiFiles = entries.filter((file) => file.name.startsWith('wiki/') && file.name.endsWith('.md'))
      if (sourceFiles.length === 0 && wikiFiles.length === 0) warnings.push('缺少 wiki/ 与 sources/normalized/，检索将无结果')
      if (!entries.some((file) => file.name === 'KNOWLEDGE.md')) warnings.push('缺少 KNOWLEDGE.md（建议补充包导览）')
      for (const file of sourceFiles.slice(0, 20)) {
        const text = file.data.toString('utf8')
        if (!/<a id="L\d+"><\/a>/.test(text)) {
          warnings.push('sources 缺少行锚点: ' + file.name)
          break
        }
      }
      fs.rmSync(dest, { recursive: true, force: true })
      fs.mkdirSync(packsDir, { recursive: true })
      fs.renameSync(temp, dest)
      moved = true
      const digest = sha256(buffer)
      const data = registry()
      const sources = Array.isArray(manifest.sources)
        ? manifest.sources.map((source) => ({ id: source.id, originalName: source.originalName, normalizedPath: source.normalizedPath, sizeBytes: source.sizeBytes }))
        : []
      data.packs[dirName] = {
        baseId: id,
        revisionId: revision,
        revision: manifest.revision ?? revision,
        name,
        description: manifest.description || '',
        scope: manifest.scope || 'local',
        sha256: digest,
        bytes: buffer.length,
        dir: path.posix.join('packs', dirName),
        sources,
        local: true,
        syncedAt: new Date().toISOString(),
      }
      saveRegistry(data)
      writeBound(data)
      return { status: exists ? 'replaced' : 'imported', id, revision, dirName, name, files: entries.length, warnings }
    } finally {
      if (!moved) fs.rmSync(temp, { recursive: true, force: true })
    }
  }

  /** Remove a locally imported pack and drop it from every workspace binding. */
  function removeLocalPack(baseId, revisionId) {
    const data = registry()
    const dirName = revisionId
      ? String(baseId) + '@' + String(revisionId)
      : Object.entries(data.packs).find(([, pack]) => pack && pack.local && String(pack.baseId) === String(baseId))?.[0]
    const pack = dirName ? data.packs[dirName] : undefined
    if (!pack) throw new Error('未找到本地知识包：' + baseId)
    if (!pack.local) throw new Error('只能删除本地导入的知识包')
    fs.rmSync(path.join(root, pack.dir), { recursive: true, force: true })
    delete data.packs[dirName]
    saveRegistry(data)
    writeBound(data)
    const bindings = loadBindings()
    let unbound = 0
    for (const entry of Object.values(bindings.workspaces || {})) {
      if (!Array.isArray(entry.bases)) continue
      const next = entry.bases.filter((value) => String(value) !== String(baseId))
      if (next.length !== entry.bases.length) {
        entry.bases = next
        if (entry.revisions && typeof entry.revisions === 'object') delete entry.revisions[String(baseId)]
        // The fingerprint must not keep listing the removed base.
        entry.fingerprint = bindingFingerprint(
          next.map((value) => {
            const known = Object.values(data.packs).find((candidate) => candidate && String(candidate.baseId) === String(value))
            return `${value}@${known ? known.revisionId ?? '' : ''}`
          }),
        )
        entry.updatedAt = new Date().toISOString()
        unbound += 1
      }
    }
    if (unbound > 0) saveBindings(bindings)
    return { removed: dirName, unbound }
  }

  return {
    root,
    boundPath,
    sync,
    options,
    optionsData,
    localPacks,
    importLocalPack,
    removeLocalPack,
    workspaceState,
    isEnabled,
    setEnabled,
    bind,
    bindData,
    bindingStatus,
    bindings,
    bindingsPath,

    list: formatList,
    search,
    read,
    exportWorkspace,
    registry,
  }
}

/** Raw tool definitions registered against `ctx.tools`. */
export function knowledgeToolDefinitions(knowledge) {
  const output = textOutput
  return [
    {
      name: 'yonyou_knowledge_options',
      description:
        '列出当前用友账号下可绑定的知识库（id、名称、范围、revision、体积、是否已同步/已绑定），不下载任何内容。用于让用户选择要绑定到工作区的知识库。',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选：工作区绝对路径；省略时用当前会话工作区' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        return knowledge.options(resolveWorkspace(args, exec))
      },
    },
    {
      name: 'yonyou_knowledge_bind',
      description:
        '把一个工作区绑定到指定的用友知识库集合（bases 填 id 或名称），并只同步这些库。省略 workspace 时用当前会话工作区；传空 bases 表示清空绑定。',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选：工作区绝对路径；省略时用当前会话工作区' },
          bases: {
            type: 'array',
            items: { type: 'string' },
            description: '知识库 id 或名称列表；空数组表示清空绑定',
          },
          sync: { type: 'boolean', description: '是否立即下载并解压所选知识库，默认 true' },
        },
        required: ['bases'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        return knowledge.bind(resolveWorkspace(args, exec), args.bases, { sync: args.sync !== false })
      },
    },
    {
      name: 'yonyou_knowledge_list',
      description: '列出本机已同步的用友知识库与当前工作区的绑定/同步状态（已同步或待同步）。',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选：工作区绝对路径；省略时用当前会话工作区' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        return knowledge.list(resolveWorkspace(args, exec))
      },
    },
    {
      name: 'yonyou_knowledge_sync',
      description:
        '按插件配置 knowledge.bases 同步用友云端知识库的运行包（不传 base 时同步全部配置项；也可传单个知识库 id 或名称）。返回同步/缓存/失败明细。',
      parameters: {
        type: 'object',
        properties: {
          base: { type: 'string', description: '可选：知识库 id 或名称；省略则同步配置中的全部' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args) {
        const result = await knowledge.sync(args && args.base ? args.base : undefined)
        return JSON.stringify(result, null, 2)
      },
    },
    {
      name: 'yonyou_knowledge_search',
      description:
        '在已同步的用友知识库中做有界检索，返回最多 5 条证据卡（知识库、页面/锚点、摘录、可引用锚点）。省略 pack 时按当前工作区的绑定集合检索。企业事实必须引用 source:<id>:L<n>；证据不足要直说，不要用常识补。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词；中文长句请拆成 2-4 字核心词，数字/编号原样' },
          pack: { type: 'string', description: '可选：限定知识库（id、名称或 id@revision）' },
          workspace: { type: 'string', description: '可选：工作区绝对路径；省略时用当前会话工作区' },
          limit: { type: 'number', description: '证据卡数量，默认 5，最大 10' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        return knowledge.search(args.query, {
          pack: args.pack,
          limit: args.limit,
          // Always resolve the workspace so the kill switch (isEnabled) applies
          // even when an explicit pack is passed.
          workspace: resolveWorkspace(args, exec),
        })
      },
    },
    {
      name: 'yonyou_knowledge_read',
      description:
        '按锚点或行号读取知识包内的一个 Markdown 页面片段（默认 40 行）。先用 search 找到锚点，再按需补读，不要整篇读入。',
      parameters: {
        type: 'object',
        properties: {
          pack: { type: 'string', description: '知识库（id、名称或 id@revision）' },
          path: { type: 'string', description: '包内相对路径，例如 wiki/topics/xxx.md 或 sources/normalized/xxx.md' },
          anchor: { type: 'string', description: '可选：锚点号，如 L613 或 613' },
          offset: { type: 'number', description: '可选：1 起始行号（无锚点时使用）' },
          limit: { type: 'number', description: '读取行数，默认 40，最大 200' },
        },
        required: ['pack', 'path'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        return knowledge.read({
          pack: args.pack,
          path: args.path,
          anchor: args.anchor,
          offset: args.offset,
          limit: args.limit,
          // Internal handle (not a tool parameter): enforces the workspace kill switch.
          workspace: resolveWorkspace(args, exec),
        })
      },
    },
    {
      name: 'yonyou_knowledge_export',
      description:
        '把已同步知识库的注册表导出到指定工作区的 .delivery/knowledge/BOUND.md（路径为缓存绝对路径），供其他工具或桌面客户端共用；默认不导出。',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '目标工作区根目录；省略时用当前工作目录' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args) {
        return knowledge.exportWorkspace((args && args.workspace) || process.cwd())
      },
    },
  ]
}
