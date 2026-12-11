/**
 * dsh-yonyou skill market — keeps skills synced from the Yonyou market in a
 * private cache and installs only the selected ones into a workspace's
 * `.dsh/skills` directory, so each workspace sees its own set.
 *
 * Cache:  <dataDir>/skill/<name>/SKILL.md | <name>.md
 * State:  <dataDir>/skills.json  { workspaces: { <key>: { skills: [...] } } }
 * Target: <workspace>/.dsh/skills/<name>/SKILL.md | <name>.md
 *
 * @module dsh-yonyou/skillmarket
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { unzip } from './knowledge.js'
import { readJson, writeJson } from './shared.js'

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Skills shipped inside the package; installed into every workspace that uses the plugin. */
const BUNDLED_SKILLS = ['knowledge-query']
/** Global-only skills are copied to <dshHome>/skills and never installed per workspace. */
const GLOBAL_ONLY_SKILLS = ['knowledge-pack-builder']
const BUNDLED_HIDDEN = new Set([...BUNDLED_SKILLS, ...GLOBAL_ONLY_SKILLS])
const GLOBAL_ONLY_SET = new Set(GLOBAL_ONLY_SKILLS)

/** Bounded cache backfill: a legacy manifest must not stall the pane on N calls. */
const ENRICH_CONCURRENCY = 4
const ENRICH_TIMEOUT_MS = 8000

/**
 * Version labels come from both the catalog card and the stored zip metadata,
 * so trim them and drop a leading "v" before comparing ("v1.2.0" is "1.2.0").
 */
function normalizeVersion(value) {
  return String(value === undefined || value === null ? '' : value).trim().replace(/^v/i, '').trim()
}

/** Resolve at most `ms` from now: a stuck platform call must not stall a page. */
function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Workspace paths arrive from the panel and from tool calls. Reject relative
 * paths and traversal before anything is read or deleted below `.dsh/skills`.
 * (The gateway does not hand us the list of known workspaces, so this is the
 * strongest local check available without inventing an interface.)
 */
function assertWorkspacePath(workspace) {
  if (typeof workspace !== 'string' || workspace.trim() === '') throw new Error('workspace required')
  if (!path.isAbsolute(workspace)) throw new Error('workspace must be an absolute path')
  if (workspace.replace(/\\/g, '/').split('/').includes('..')) throw new Error('workspace must not contain ".."')
}

/** In-process apply queue: two saves must not interleave installs and removals. */
let applyQueue = Promise.resolve()
/** In-flight downloads by market id, so one package is not unpacked twice. */
const downloadsInFlight = new Map()

function serializeApply(task) {
  const run = applyQueue.then(task, task)
  applyQueue = run.then(() => {}, () => {})
  return run
}

function workspaceKey(workspace) {
  const normalized = String(workspace).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function stripQuotes(value) {
  if (value === undefined) return undefined
  const trimmed = String(value).trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function cleanMetaText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Market skills ship either one folder or a bundle of folders (skillFolderNames). */
function parseFolderNames(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',')
  const folders = []
  const seen = new Set()
  for (const item of list) {
    const folder = String(item || '').trim()
    if (NAME_PATTERN.test(folder) && !seen.has(folder)) {
      seen.add(folder)
      folders.push(folder)
    }
  }
  return folders
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return undefined
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (field) fields[field[1]] = field[2]
  }
  return fields
}

export function createSkillMarket({ session, dataDir, log = () => {} }) {
  const marketRoot = path.join(dataDir, 'skill')
  const storePath = path.join(dataDir, 'skills.json')
  const manifestPath = path.join(dataDir, 'skill-market.json')

  function load() {
    const data = readJson(storePath)
    if (!data || typeof data !== 'object' || !data.workspaces || typeof data.workspaces !== 'object') {
      return { version: 1, workspaces: {} }
    }
    return data
  }

  function save(data) {
    writeJson(storePath, data)
  }

  async function readDescription(file) {
    try {
      const text = await fsp.readFile(file, 'utf8')
      const fields = parseFrontmatter(text)
      if (!fields) return undefined
      const name = stripQuotes(fields.name)
      const description = stripQuotes(fields.description)
      if (!name || !description || !NAME_PATTERN.test(name)) return undefined
      return { name, description }
    } catch {
      return undefined
    }
  }

  /** Map every cached folder to the market package (manifest entry) that ships it. */
  function manifestOwners(manifest = loadManifest()) {
    const owners = new Map()
    for (const [id, entry] of Object.entries(manifest.items || {})) {
      if (!entry || !entry.folder) continue
      const folders = parseFolderNames(entry.folders)
      if (folders.length === 0) folders.push(entry.folder)
      for (const folder of folders) {
        if (!owners.has(folder)) owners.set(folder, { id, entry })
      }
    }
    return owners
  }

  /** Skills available in the private market cache. */
  async function listMarket() {
    const owners = manifestOwners()
    const skills = []
    let entries
    try {
      entries = await fsp.readdir(marketRoot, { withFileTypes: true })
    } catch {
      return skills
    }
    for (const entry of entries) {
      // A download staging/backup directory is transient, never a cached skill.
      if (entry.name.includes('.tmp-') || entry.name.includes('.old-')) continue
      const full = path.join(marketRoot, entry.name)
      let file
      let kind = 'directory'
      if (entry.isDirectory()) file = path.join(full, 'SKILL.md')
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        file = full
        kind = 'file'
      } else continue
      const parsed = await readDescription(file)
      if (!parsed) continue
      // The skill's own frontmatter stays authoritative for the agent-facing
      // description; the market title/blurb are display metadata kept in the
      // manifest so the cache pane reads exactly like the market card.
      const owner = owners.get(parsed.name)
      const meta = owner ? owner.entry : {}
      const bundleFolders = owner
        ? (parseFolderNames(meta.folders).length > 0 ? parseFolderNames(meta.folders) : [meta.folder])
        : []
      skills.push({
        name: parsed.name,
        title: cleanMetaText(meta.title) || parsed.name,
        description: parsed.description,
        marketDescription: cleanMetaText(meta.description),
        version: cleanMetaText(meta.version),
        icon: cleanMetaText(meta.icon),
        bundleId: owner ? owner.id : '',
        bundleTitle: owner ? cleanMetaText(meta.title) : '',
        bundleVersion: owner ? cleanMetaText(meta.version) : '',
        bundleFolders,
        bundleSize: bundleFolders.length,
        path: full,
        kind,
      })
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name))
  }

  function targetSkillsRoot(workspace) {
    return path.join(workspace, '.dsh', 'skills')
  }

  /**
   * Skills that already exist in the workspace's `.dsh/skills`. Skills the
   * previous Yonyou Bridge app (or any other tool) installed there never went
   * through this plugin's private cache, so the folder itself is the only
   * source of truth we have. They are surfaced as local entries and adopted
   * into the workspace record the next time the user saves.
   */
  async function scanWorkspace(workspace) {
    const root = targetSkillsRoot(workspace)
    const skills = []
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return skills
    }
    for (const entry of entries) {
      // Skip swap staging left behind by an interrupted save: it is not a skill.
      if (entry.name.includes('.tmp-') || entry.name.includes('.old-')) continue
      const full = path.join(root, entry.name)
      let file
      let name = entry.name
      let kind = 'directory'
      if (entry.isDirectory()) {
        file = path.join(full, 'SKILL.md')
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        file = full
        name = entry.name.slice(0, -3)
        kind = 'file'
      } else continue
      let text
      try {
        text = await fsp.readFile(file, 'utf8')
      } catch {
        continue
      }
      const fields = parseFrontmatter(text) || {}
      skills.push({ name, description: stripQuotes(fields.description) || '', path: full, kind, local: true })
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Workspace folders may predate the plugin, so the market package that ships
   * them is unknown at scan time. Resolve the folder to its market entry (the
   * manifest is the cheap path, the platform catalog the fallback) and borrow
   * the same title/blurb/icon the market card shows, otherwise the cache pane
   * would fall back to the raw kebab-case folder name.
   */
  async function labelLocalSkills(local) {
    if (local.length === 0) return local
    const manifest = loadManifest()
    let owners = manifestOwners(manifest)
    const unknown = local.map((skill) => skill.name).filter((name) => !owners.has(name))
    if (session && unknown.length > 0) {
      // The platform has no folder→package endpoint, so walk the catalog once
      // and remember every match. Deployed folders that are in no catalog page
      // stay unresolved; the walk is retried at a slow cadence (see below).
      const scannedAt = manifest.catalogScannedAt ? Date.parse(manifest.catalogScannedAt) : 0
      if (!scannedAt || Date.now() - scannedAt > 6 * 60 * 60 * 1000) {
        const pending = new Set(unknown)
        const scanned = []
        let pagesRead = 0
        let scanFailed = false
        let complete = false
        try {
          for (let page = 0; page < 20 && pending.size > 0; page += 1) {
            const query = new URLSearchParams({ page: String(page), size: '50' })
            const data = await session.apiJson('/api/skill-market/user-skills?' + query.toString())
            const items = data && Array.isArray(data.items) ? data.items : []
            pagesRead += 1
            for (const item of items) {
              if (!item) continue
              const folders = parseFolderNames(item.skillFolderNames)
              for (const folder of folders) {
                if (!pending.has(folder)) continue
                manifest.items[String(item.id)] = {
                  folder,
                  folders,
                  name: folder,
                  title: cleanMetaText(item.name),
                  description: cleanMetaText(item.description),
                  icon: cleanMetaText(item.icon),
                  version: cleanMetaText(item.version),
                }
                if (!scanned.includes(String(item.id))) scanned.push(String(item.id))
                pending.delete(folder)
              }
            }
            if (!data || !data.hasMore || items.length === 0) {
              complete = true
              break
            }
          }
        } catch (error) {
          scanFailed = true
          log('skill market catalog scan failed: ' + error.message)
        }
        // Only a complete walk is remembered as "scanned": a failed/partial
        // walk must retry on the next refresh instead of hiding behind the
        // cache window. Folders the walk proved absent stay unresolved.
        const current = loadManifest()
        for (const id of scanned) if (!current.items[id]) current.items[id] = manifest.items[id]
        if (!scanFailed && (pending.size === 0 || complete)) current.catalogScannedAt = new Date().toISOString()
        saveManifest(current)
        owners = manifestOwners(current)
      }
    }
    return local.map((skill) => {
      const owner = owners.get(skill.name)
      if (!owner) return skill
      const meta = owner.entry || {}
      const folders = parseFolderNames(meta.folders)
      return {
        ...skill,
        title: cleanMetaText(meta.title) || skill.name,
        marketDescription: cleanMetaText(meta.description),
        icon: cleanMetaText(meta.icon),
        version: cleanMetaText(meta.version),
        bundleId: owner.id,
        bundleTitle: cleanMetaText(meta.title),
        bundleVersion: cleanMetaText(meta.version),
        bundleFolders: folders.length > 0 ? folders : [meta.folder],
      }
    })
  }

  /**
   * Copy a skill next to its final path, then swap it in with rename: an
   * interrupted or concurrent save never leaves a half-copied folder behind.
   */
  async function swapIntoPlace(target, prepare) {
    const staging = target + '.tmp-' + process.pid
    const backup = target + '.old-' + process.pid
    await fsp.rm(staging, { recursive: true, force: true })
    try {
      await prepare(staging)
      await fsp.rm(backup, { recursive: true, force: true })
      let moved = false
      if (fs.existsSync(target)) {
        await fsp.rename(target, backup)
        moved = true
      }
      try {
        await fsp.rename(staging, target)
      } catch (error) {
        if (moved) {
          try {
            await fsp.rename(backup, target)
          } catch (restoreError) {
            log('skill install rollback failed for ' + target + ': ' + restoreError.message)
          }
        }
        throw error
      }
      await fsp.rm(backup, { recursive: true, force: true })
    } finally {
      await fsp.rm(staging, { recursive: true, force: true })
    }
  }

  async function installOne(root, skill) {
    fs.mkdirSync(root, { recursive: true })
    if (skill.kind === 'directory') {
      const target = path.join(root, skill.name)
      await swapIntoPlace(target, (staging) => fsp.cp(skill.path, staging, { recursive: true, force: true }))
    } else {
      const target = path.join(root, skill.name + '.md')
      await swapIntoPlace(target, (staging) => fsp.copyFile(skill.path, staging))
    }
  }

  async function removeOne(root, name) {
    await fsp.rm(path.join(root, name), { recursive: true, force: true })
    await fsp.rm(path.join(root, name + '.md'), { force: true })
  }

  /** Skills the plugin provides globally (installed in <dshHome>/skills). */
  function globalSkills() {
    const root = path.join(path.dirname(dataDir), 'skills')
    const out = []
    for (const name of GLOBAL_ONLY_SKILLS) {
      const file = path.join(root, name, 'SKILL.md')
      try {
        if (!fs.existsSync(file)) continue
        const text = fs.readFileSync(file, 'utf8')
        const front = /^---\n([\s\S]*?)\n---/.exec(text)
        let description = ''
        if (front) {
          const match = /^description:\s*(.+)$/m.exec(front[1])
          if (match) description = match[1].trim().replace(/^["']|["']$/g, '')
        }
        out.push({ name, description, path: path.join(root, name), global: true })
      } catch (error) {
        log('global skill read failed for ' + name + ': ' + error.message)
      }
    }
    return out
  }

  /** Current market list plus what this workspace already has installed. */
  async function describe(workspace) {
    if (workspace) assertWorkspacePath(workspace)
    await enrichCache()
    const [cache, scanned] = await Promise.all([
      listMarket(),
      workspace ? scanWorkspace(workspace) : Promise.resolve([]),
    ])
    const local = workspace ? await labelLocalSkills(scanned) : scanned
    const record = workspace ? load().workspaces[workspaceKey(workspace)] : undefined
    const recorded = record && Array.isArray(record.skills) ? record.skills : []
    const localNames = local.map((skill) => skill.name)
    const cacheNames = new Set(cache.map((skill) => skill.name))
    const installed = [...new Set([...recorded, ...localNames])]
    const installedSet = new Set(installed)
    const visibleCache = cache.filter((skill) => !BUNDLED_HIDDEN.has(skill.name))
    const visibleLocal = local.filter((skill) => !cacheNames.has(skill.name) && !BUNDLED_HIDDEN.has(skill.name))

    // Everything shipped by one market entry is managed as one bundle: a market
    // package that contains several SKILL.md folders is still one row here, and
    // one checkbox installs or removes all of its skills.
    const groups = new Map()
    for (const skill of visibleCache) {
      const key = skill.bundleId ? 'market:' + skill.bundleId : 'cache:' + skill.name
      let bundle = groups.get(key)
      if (!bundle) {
        bundle = {
          id: key,
          market: Boolean(skill.bundleId),
          title: skill.bundleTitle || skill.title || skill.name,
          description: skill.bundleTitle ? skill.marketDescription : '',
          icon: skill.icon || '📦',
          version: skill.bundleVersion || skill.version || '',
          folders: skill.bundleFolders || [],
          skills: [],
        }
        groups.set(key, bundle)
      }
      bundle.skills.push(skill)
    }
    for (const skill of visibleLocal) {
      // A package that is deployed but not cached still belongs to a market
      // entry: keep it on the same `market:<id>` row the download would create,
      // so the cache pane shows the market package instead of one raw folder.
      const key = skill.bundleId ? 'market:' + skill.bundleId : 'local:' + skill.name
      let bundle = groups.get(key)
      if (!bundle) {
        bundle = {
          id: key,
          market: Boolean(skill.bundleId),
          // The folder lives in the workspace, whether or not the market
          // package is cached: keep the "本工作区已有" flag on the row.
          local: true,
          title: skill.bundleTitle || skill.title || skill.name,
          description: skill.bundleId ? (skill.marketDescription || skill.description || '') : (skill.description || ''),
          icon: skill.icon || '📦',
          version: skill.bundleVersion || skill.version || '',
          folders: skill.bundleFolders || [],
          skills: [],
        }
        groups.set(key, bundle)
      }
      bundle.skills.push(skill)
    }
    const bundles = [...groups.values()].map((bundle) => {
      bundle.skills.sort((a, b) => a.name.localeCompare(b.name))
      const all = bundle.skills.map((skill) => skill.name)
      const deployed = all.filter((name) => installedSet.has(name))
      return {
        ...bundle,
        skillCount: all.length,
        installedCount: deployed.length,
        installedNames: deployed,
        fullyInstalled: all.length > 0 && deployed.length === all.length,
        partiallyInstalled: deployed.length > 0 && deployed.length < all.length,
      }
    }).sort((a, b) => Number(b.market) - Number(a.market) || String(a.title).localeCompare(String(b.title)))

    return {
      workspace: workspace || null,
      target: workspace ? targetSkillsRoot(workspace) : null,
      market: visibleCache.concat(visibleLocal),
      bundles,
      installed,
      local: localNames,
      global: globalSkills(),
    }
  }

  /**
   * Install exactly `names` into the workspace and remove the deselected ones.
   *
   * `removeUntracked` is the user-save path: the cache pane also lists skill
   * folders that were never adopted into the workspace record (left over from
   * the previous app, or a git checkout), and unchecking one of those rows must
   * delete the folder too — otherwise the next reload sees the folder again and
   * the checkbox springs back. Internal callers (bundled-skill bootstrap, clear)
   * keep to the record so they never touch folders they do not own.
   */
  async function apply(workspace, names, options = {}) {
    assertWorkspacePath(workspace)
    // Two overlapping saves (panel click, bundled bootstrap) must not interleave
    // their installs and removals; run the whole mutation one at a time.
    return serializeApply(() => applyUnlocked(workspace, names, options))
  }

  async function applyUnlocked(workspace, names, options = {}) {
    const wanted = [...new Set((Array.isArray(names) ? names : []).map(String))].filter((name) => !GLOBAL_ONLY_SET.has(name))
    const [market, local] = await Promise.all([listMarket(), scanWorkspace(workspace)])
    const byName = new Map()
    for (const skill of local) byName.set(skill.name, skill)
    // Cache wins over the local copy so "save" refreshes a downloaded skill.
    for (const skill of market) byName.set(skill.name, skill)
    const unknown = wanted.filter((name) => !byName.has(name))
    const data = load()
    const key = workspaceKey(workspace)
    const record = data.workspaces[key] || { workspace, skills: [] }
    const previous = Array.isArray(record.skills) ? record.skills : []
    const previousSet = new Set(previous)
    const localNames = new Set(local.map((skill) => skill.name))
    // Bundled skills are hidden from the panel, so a save never names them. Treat
    // a bundled skill this workspace already has (recorded or on disk) and that
    // is still available as wanted, otherwise the invisible built-in skill would
    // be deleted by the `removeUntracked` cleanup on every single save.
    const implicitBundled = BUNDLED_SKILLS.filter((name) => (previousSet.has(name) || localNames.has(name)) && byName.has(name))
    const install = [...new Set([...wanted.filter((name) => byName.has(name)), ...implicitBundled])]
    const installSet = new Set(install)
    const explicitSet = new Set(wanted)
    const marketNames = new Set(market.map((skill) => skill.name))
    const root = targetSkillsRoot(workspace)
    const removalTargets = new Set(previous)
    if (options.removeUntracked) {
      for (const skill of local) {
        if (BUNDLED_HIDDEN.has(skill.name)) continue
        removalTargets.add(skill.name)
      }
    }
    const removed = []
    for (const name of removalTargets) {
      if (installSet.has(name)) continue
      try {
        await removeOne(root, name)
        removed.push(name)
      } catch (error) {
        log('skill remove failed for ' + name + ': ' + error.message)
      }
    }
    const installed = []
    const installedAll = []
    const details = { ...(record.details && typeof record.details === 'object' ? record.details : {}) }
    for (const name of install) {
      try {
        const skill = byName.get(name)
        if (marketNames.has(name)) {
          await installOne(root, skill)
        }
        // A workspace-local skill is already in place: adopt it into the record
        // so later saves can manage (or remove) it like any downloaded skill.
        installedAll.push(name)
        if (explicitSet.has(name)) installed.push(name)
        details[name] = { installedAt: new Date().toISOString(), version: (skill && skill.version) || '' }
      } catch (error) {
        log('skill install failed for ' + name + ': ' + error.message)
      }
    }
    for (const name of Object.keys(details)) {
      if (!installSet.has(name)) delete details[name]
    }
    // Record only skills that are actually on disk: an install that failed must
    // not be reported back as deployed, or the next save silently keeps it out
    // of sync with `.dsh/skills`. The response lists only what the caller asked
    // for; the implicit bundled skill stays in the record but is not reported, so
    // the panel's "已部署 N 个技能" count is still what the user selected.
    const installedAllSet = new Set(installedAll)
    const kept = install.filter((name) => installedAllSet.has(name))
    // Re-read and replace only this workspace's key: another process sharing the
    // data dir may have saved a different workspace while the installs ran.
    const latest = load()
    latest.workspaces[key] = { workspace, skills: kept, details, updatedAt: new Date().toISOString() }
    save(latest)
    return { workspace, target: root, installed, removed, unknown, market: market.map((skill) => skill.name) }
  }

  /**
   * Remove every skill this plugin installed for the workspace. Bundled skills
   * this workspace already has stay installed: the panel never shows them, so
   * "clear" cannot mean uninstalling them.
   */
  async function clear(workspace) {
    return apply(workspace, [])
  }

  function loadManifest() {
    const data = readJson(manifestPath)
    return data && typeof data === 'object' && data.items && typeof data.items === 'object' ? data : { version: 1, items: {} }
  }

  function saveManifest(data) {
    writeJson(manifestPath, data)
  }

  /**
   * Display metadata of one market skill: the title/blurb shown on the market
   * card. Callers that already know it (the download pane does) pass it in;
   * otherwise ask the platform once and remember the answer in the manifest.
   */
  async function skillDetails(id, known = {}) {
    const details = {
      title: cleanMetaText(known.name || known.title),
      description: cleanMetaText(known.description),
      icon: cleanMetaText(known.icon),
      version: cleanMetaText(known.version),
      folders: parseFolderNames(known.folders || known.skillFolderNames),
    }
    if ((!details.title || !details.description || details.folders.length === 0) && session) {
      try {
        const item = await session.apiJson('/api/skill-market/user-skills/' + encodeURIComponent(String(id)))
        if (item) {
          details.title = details.title || cleanMetaText(item.name)
          details.description = details.description || cleanMetaText(item.description)
          details.icon = details.icon || cleanMetaText(item.icon)
          details.version = details.version || cleanMetaText(item.version)
          if (details.folders.length === 0) details.folders = parseFolderNames(item.skillFolderNames)
        }
      } catch (error) {
        log('skill market details failed for ' + id + ': ' + error.message)
      }
    }
    return details
  }

  /**
   * The full public market card for one entry, used by the read-only detail
   * drawer. The catalog list truncates tags and omits publisher/usage fields,
   * and a cached package has no catalog item at all, so ask by id.
   */
  async function marketMeta(id) {
    if (!session) throw new Error('not signed in')
    const item = await session.apiJson('/api/skill-market/user-skills/' + encodeURIComponent(String(id)))
    if (!item || typeof item !== 'object') throw new Error('skill not found')
    const versions = Array.isArray(item.versions) ? item.versions : []
    const latest = versions.find((entry) => entry && entry.status === 'active') || versions[0] || {}
    return {
      id: String(item.id || id),
      name: cleanMetaText(item.name),
      description: cleanMetaText(item.description),
      version: cleanMetaText(item.version),
      icon: cleanMetaText(item.icon),
      category: cleanMetaText(item.category),
      categoryGroup: cleanMetaText(item.categoryGroup),
      tags: Array.isArray(item.tags) ? item.tags.map((tag) => cleanMetaText(tag)).filter(Boolean).slice(0, 12) : [],
      zipFileSize: Number(item.zipFileSize) || 0,
      downloads: Number(item.downloadCount) || 0,
      rating: Number(item.avgRating) || 0,
      ratingCount: Number(item.ratingCount) || 0,
      invocations: Number(item.invocationCount) || 0,
      folders: parseFolderNames(item.skillFolderNames),
      uploader: cleanMetaText(item.uploaderName),
      organization: cleanMetaText(item.scopeName || item.organization),
      updatedAt: cleanMetaText(item.updatedAt),
      createdAt: cleanMetaText(item.createdAt),
      docUrl: cleanMetaText(item.docUrl),
      promptTemplate: cleanMetaText(item.promptTemplate),
      changelog: cleanMetaText(latest.changelog),
    }
  }

  /**
   * Entries cached before the manifest kept display metadata only have the
   * folder name; backfill them by id so the downloaded pane can show the same
   * name/blurb as the market card. Failed lookups are retried after an hour.
   */
  async function enrichCache() {
    const manifest = loadManifest()
    if (!session) return manifest
    const now = Date.now()
    const pending = Object.entries(manifest.items || {}).filter(([, entry]) => {
      if (!entry || !entry.folder) return false
      const complete = entry.title && parseFolderNames(entry.folders).length > 0
      if (complete) return false
      const checkedAt = entry.metaCheckedAt ? Date.parse(entry.metaCheckedAt) : 0
      return !checkedAt || now - checkedAt > 60 * 60 * 1000
    })
    if (pending.length === 0) return manifest
    const updated = []
    const deadline = now + ENRICH_TIMEOUT_MS
    const queue = [...pending]
    const worker = async () => {
      while (queue.length > 0) {
        // A backlog of legacy entries is a cache warm-up, not a page load: stop
        // once the time budget is spent and leave the rest to the next call.
        if (Date.now() > deadline) return
        const [id, entry] = queue.shift()
        let details
        try {
          details = await withTimeout(skillDetails(id), deadline - Date.now())
        } catch (error) {
          // Keep the retry marker (or leave the entry untouched) so the warm-up
          // resumes on a later call instead of failing the whole pane.
          log('skill market cache warm-up failed for ' + id + ': ' + error.message)
          continue
        }
        const patch = {}
        if (details.title || details.description || details.folders.length > 0) {
          if (details.title) patch.title = details.title
          if (details.description) patch.description = details.description
          if (details.icon) patch.icon = details.icon
          if (details.version && !entry.version) patch.version = details.version
          if (details.folders.length > 0) {
            // Legacy entries only knew the first folder; remember the whole bundle
            // so the pane can collapse its skills into one row.
            patch.folders = details.folders
          }
        } else {
          patch.metaCheckedAt = new Date().toISOString()
        }
        updated.push([id, patch])
      }
    }
    await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, pending.length) }, worker))
    if (updated.length === 0) return manifest
    // Merge into a fresh read, so a concurrent download or catalog scan that
    // wrote the manifest in the meantime is not overwritten by this warm-up.
    const current = loadManifest()
    for (const [id, patch] of updated) {
      const entry = current.items[id]
      if (!entry) continue
      Object.assign(entry, patch)
      if (!patch.metaCheckedAt) delete entry.metaCheckedAt
    }
    saveManifest(current)
    return manifest
  }

  /** Query the platform skill market catalog. */
  async function catalog({ page = 0, size = 50, categoryGroup = '', category = '', keyword = '' } = {}) {
    if (!session) throw new Error('not signed in')
    const query = new URLSearchParams({ page: String(page), size: String(size) })
    if (keyword) query.set('keyword', keyword)
    if (categoryGroup && categoryGroup !== 'all') query.set('categoryGroup', categoryGroup)
    if (category && ['delivery', 'aicoding', 'user_shared'].includes(categoryGroup)) query.set('category', category)
    return await session.apiJson('/api/skill-market/user-skills?' + query.toString())
  }

  /** Platform category groups with their sub-categories and counts. */
  async function categories() {
    if (!session) throw new Error('not signed in')
    const data = await session.apiJson('/api/skill-market/categories')
    return data && Array.isArray(data.groups) ? data : { groups: [] }
  }

  /**
   * Mirror of knowledge.js's private `safeRelative`: skill zips are extracted
   * here, and the same traversal rules must apply. knowledge.js does not export
   * that helper, so the rules are kept in sync here instead of importing them.
   */
  function safeZipPath(name) {
    if (!name || String(name).includes('\u0000')) return undefined
    const normalized = String(name).replace(/\\/g, '/')
    if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined
    const parts = normalized.split('/')
    if (parts.some((part) => part === '..' || part === '.' || part === '')) return undefined
    return normalized
  }

  /** Download one skill zip into the private market cache. */
  async function download(id, version = '', known = {}) {
    if (!session) throw new Error('not signed in')
    // One package at a time per id: a double click or two panes must not unpack
    // the same zip twice, or interleave the two folder swaps.
    const key = String(id)
    const inFlight = downloadsInFlight.get(key)
    if (inFlight) return inFlight
    const task = downloadNow(key, version, known).finally(() => downloadsInFlight.delete(key))
    downloadsInFlight.set(key, task)
    return task
  }

  async function downloadNow(id, version, known = {}) {
    const meta = known && typeof known === 'object' ? known : {}
    const buffer = await session.apiBuffer('/api/skill-market/user-skills/' + encodeURIComponent(id) + '/zip')
    const files = unzip(buffer)
    // A market entry can ship a bundle: several top-level '<folder>/SKILL.md'
    // skills inside one zip. They stay flat on disk but the manifest records
    // every folder so the downloaded pane can treat the zip as one package.
    const zipFolders = []
    const seenFolders = new Set()
    for (const file of files) {
      const match = /^([^/]+)\/SKILL\.md$/.exec(file.name)
      if (match && !seenFolders.has(match[1])) {
        seenFolders.add(match[1])
        zipFolders.push(match[1])
      }
    }
    if (zipFolders.length === 0) throw new Error('skill archive has no top-level SKILL.md')
    for (const name of zipFolders) {
      if (!NAME_PATTERN.test(name)) throw new Error('skill folder name is not kebab-case: ' + name)
    }
    const folder = zipFolders[0]
    // Unpack next to the cache first and swap the entries in afterwards: a
    // failed or partial download must never replace the working cached copy.
    const staging = path.join(marketRoot, '.tmp-' + String(id).replace(/[^A-Za-z0-9._-]/g, '_') + '-' + process.pid)
    fs.mkdirSync(staging, { recursive: true })
    try {
      for (const file of files) {
        const relative = safeZipPath(file.name)
        if (!relative) throw new Error('unsafe path in skill archive: ' + file.name)
        const target = path.join(staging, relative)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, file.data)
      }
      // The market item itself is the authority for the cached version: the
      // panel may echo a stale card version, so it is only a last resort when
      // the lookup itself fails.
      let marketVersion = ''
      try {
        const item = await session.apiJson('/api/skill-market/user-skills/' + encodeURIComponent(id))
        marketVersion = normalizeVersion(item && item.version)
      } catch (error) {
        log('skill market version lookup failed for ' + id + ': ' + error.message)
      }
      const manifest = loadManifest()
      const previous = manifest.items[String(id)]
      const previousVersion = normalizeVersion(previous && previous.version)
      const cacheVersion = marketVersion || normalizeVersion(meta.version) || normalizeVersion(version) || previousVersion
      const previousFolders = previous ? parseFolderNames(previous.folders) : []
      if (previousFolders.length === 0 && previous && previous.folder) previousFolders.push(previous.folder)
      const sharedFolders = new Set()
      for (const [otherId, other] of Object.entries(manifest.items || {})) {
        if (otherId === String(id) || !other || !other.folder) continue
        const folders = parseFolderNames(other.folders)
        if (folders.length === 0) folders.push(other.folder)
        for (const name of folders) sharedFolders.add(name)
      }
      // A new version may drop a skill from the bundle; do not leave the old
      // folder behind, otherwise it would keep showing up as an unrelated cache
      // entry.
      for (const stale of previousFolders) {
        if (zipFolders.includes(stale) || sharedFolders.has(stale)) continue
        try {
          await fsp.rm(path.join(marketRoot, stale), { recursive: true, force: true })
        } catch (error) {
          log('stale skill folder cleanup failed for ' + stale + ': ' + error.message)
        }
      }
      // Swap the staged entries in. A folder another cached package also ships
      // is merged; everything else replaces the previous copy.
      for (const name of await fsp.readdir(staging)) {
        const target = path.join(marketRoot, name)
        if (sharedFolders.has(name)) {
          await fsp.cp(path.join(staging, name), target, { recursive: true, force: true })
          continue
        }
        await fsp.rm(target, { recursive: true, force: true })
        await fsp.rename(path.join(staging, name), target)
      }
      // Keep the market card's name/blurb next to the zip so the cache pane can
      // identify a skill by the same labels the user saw in the market.
      const details = await skillDetails(id, { ...meta, folders: zipFolders })
      // Re-read before writing: a download of another package may have merged
      // its manifest entry while this one was unpacking.
      const current = loadManifest()
      current.items[String(id)] = {
        folder,
        folders: zipFolders,
        name: folder,
        title: details.title,
        description: details.description,
        icon: details.icon,
        version: cacheVersion,
        downloadedAt: new Date().toISOString(),
      }
      saveManifest(current)
      return { id, folder, folders: zipFolders, version: cacheVersion, downloaded: true }
    } finally {
      await fsp.rm(staging, { recursive: true, force: true })
    }
  }

  /** Catalog merged with cache and per-workspace installed state. */
  async function describeMarket(workspace, options = {}) {
    if (workspace) assertWorkspacePath(workspace)
    const [data, cache, local] = await Promise.all([
      catalog(options),
      listMarket(),
      workspace ? scanWorkspace(workspace) : Promise.resolve([]),
    ])
    const manifest = loadManifest()
    const cachedFolders = new Set(cache.map((skill) => skill.name))
    const deployedFolders = new Set(local.map((skill) => skill.name))
    const record = workspace ? load().workspaces[workspaceKey(workspace)] : undefined
    const recorded = record && Array.isArray(record.skills) ? record.skills : []
    const installed = [...new Set([...recorded, ...deployedFolders])]
    const installedSet = new Set(installed)
    const recordDetails = record && record.details && typeof record.details === 'object' ? record.details : {}
    let manifestDirty = false
    const items = (data.items || []).map((item) => {
      const entry = manifest.items[String(item.id)]
      const platformFolders = parseFolderNames(item.skillFolderNames)
      if (entry && !entry.title && item.name) {
        // The user is looking at this card right now; remember its labels so
        // the cache pane does not have to ask the platform again.
        entry.title = String(item.name)
        entry.description = String(item.description || entry.description || '')
        entry.icon = String(item.icon || entry.icon || '')
        manifestDirty = true
      }
      if (entry && parseFolderNames(entry.folders).length === 0 && platformFolders.length > 0) {
        entry.folders = platformFolders
        manifestDirty = true
      }
      const entryFolders = entry ? parseFolderNames(entry.folders) : []
      if (entryFolders.length === 0 && entry && entry.folder) entryFolders.push(entry.folder)
      const folders = entryFolders.length > 0 ? entryFolders : platformFolders
      const folder = entry ? entry.folder : (folders[0] || '')
      const cachedVersion = entry && entry.version ? String(entry.version) : ''
      const cachedNormalized = normalizeVersion(cachedVersion)
      const marketNormalized = normalizeVersion(item.version)
      const cachedCount = folders.filter((name) => cachedFolders.has(name)).length
      const cached = folders.length > 0 && cachedCount === folders.length
      const deployedCount = folders.filter((name) => deployedFolders.has(name)).length
      const deployed = folders.length > 0 && deployedCount === folders.length
      const downloaded = cached || deployed || cachedCount > 0
      const installedAt = folders.map((name) => recordDetails[name]).find(Boolean)
      return {
        id: item.id,
        name: item.name,
        description: item.description || '',
        version: item.version || '',
        icon: item.icon || '',
        categoryGroup: item.categoryGroup || '',
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 4) : [],
        zipFileSize: item.zipFileSize || 0,
        downloads: item.downloadCount || 0,
        rating: item.avgRating || 0,
        ratingCount: item.ratingCount || 0,
        invocations: item.invocationCount || 0,
        folder,
        folders,
        skillCount: folders.length,
        cachedVersion,
        cachedCount,
        // Version labels are compared trimmed and with a leading "v" dropped:
        // "v1.2.0" on the cache and "1.2.0" on the card are the same release.
        updateAvailable: cached && Boolean(marketNormalized) && Boolean(cachedNormalized) && cachedNormalized !== marketNormalized,
        downloaded,
        cached,
        deployed,
        deployedCount,
        installed: folders.some((name) => installedSet.has(name)),
        installedAt: installedAt ? installedAt.installedAt : null,
      }
    })
    if (manifestDirty) saveManifest(manifest)
    const catalogFolders = new Set()
    for (const item of items) for (const name of item.folders) catalogFolders.add(name)
    const localByName = new Map([...cache, ...local].map((skill) => [skill.name, skill]))
    const localItems = [...localByName.values()]
      .filter((skill) => !catalogFolders.has(skill.name) && !BUNDLED_HIDDEN.has(skill.name))
      .map((skill) => ({
        id: 'local:' + skill.name,
        local: true,
        name: skill.title || skill.name,
        description: skill.marketDescription || skill.description,
        version: skill.version || '',
        icon: skill.icon || '📦',
        folder: skill.name,
        cachedVersion: '',
        updateAvailable: false,
        downloaded: true,
        cached: cachedFolders.has(skill.name),
        deployed: deployedFolders.has(skill.name),
        installed: installedSet.has(skill.name),
        installedAt: recordDetails[skill.name] ? recordDetails[skill.name].installedAt : null,
      }))
    return {
      workspace: workspace || null,
      items,
      localItems,
      installed,
      page: typeof data.page === 'number' ? data.page : (options.page || 0),
      size: options.size || 50,
      hasMore: Boolean(data.hasMore),
      totalElements: typeof data.totalElements === 'number' ? data.totalElements : items.length,
    }
  }

  /** Ensure the plugin's bundled skills are installed in a workspace that already uses it. */
  async function ensureBundled(workspace) {
    if (!workspace) return null
    const data = load()
    const key = workspaceKey(workspace)
    const record = data.workspaces[key]
    if (!record) return null
    const current = Array.isArray(record.skills) ? record.skills : []
    const currentSet = new Set(current)
    const missing = BUNDLED_SKILLS.filter((name) => !currentSet.has(name))
    if (missing.length === 0) return null
    const market = new Set((await listMarket()).map((skill) => skill.name))
    const available = missing.filter((name) => market.has(name))
    if (available.length === 0) return null
    return apply(workspace, [...current, ...available])
  }

  /** Install bundled skills into every workspace that already has a skills record. */
  async function ensureBundledForKnown() {
    const data = load()
    const results = []
    for (const record of Object.values(data.workspaces || {})) {
      try {
        const result = await ensureBundled(record.workspace)
        if (result) results.push(result)
      } catch (error) {
        log('bundled skill install failed for ' + record.workspace + ': ' + error.message)
      }
    }
    return results
  }

  return { marketRoot, describe, describeMarket, categories, download, apply, clear, listMarket, catalog, marketMeta, ensureBundled, ensureBundledForKnown }
}
