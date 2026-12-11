/**
 * Load-time sanity check for the published entry points.
 *
 * The 1.0.1 commit renamed `knowledge6.js`/`skillmarket7.js`/`prompt3.js` to
 * `knowledge.js`/`skillmarket.js`/`prompt.js` but left `index.js` importing the
 * old names, so the package only failed once DSH tried to import it. This check
 * resolves every relative import in the shipped modules and imports the entry,
 * so `npm run check` fails at build time instead of inside the host loader.
 *
 * It also parses the client bundle, every locale file and every skill script:
 * each of those is loaded as-is from the published package, so a typo there
 * never fails the module graph but breaks the panel or the skill at run time.
 *
 * Run: npm run check
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const problems = []
const shippedSet = new Set(manifest.files || [])

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

// A file registered in package.json must exist on disk. Filtering the missing
// ones out silently ships a package that fails only inside the host loader.
const shipped = (manifest.files || []).filter((entry) => entry.endsWith('.js'))
for (const file of shipped) {
  if (!fs.existsSync(path.join(root, file))) problems.push(`package.json files ${file} is missing`)
}
const modules = (shipped.length > 0 ? shipped : fs.readdirSync(root).filter((name) => name.endsWith('.js'))).filter((name) => fs.existsSync(path.join(root, name)))

for (const file of modules) {
  const text = fs.readFileSync(path.join(root, file), 'utf8')
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
    const spec = match[1]
    const target = path.resolve(path.dirname(path.join(root, file)), spec)
    if (!fs.existsSync(target)) problems.push(`${file} -> ${spec}`)
    // Anything a shipped module imports must ship too, or npm pack publishes a
    // package that only fails once the host loader reaches that import.
    const relative = path.relative(root, target)
    if (!relative.startsWith('..') && !relative.includes('node_modules') && !shippedSet.has(relative.replace(/\\/g, '/'))) {
      problems.push(`${file} imports ${spec}, which is missing from package.json files`)
    }
  }
}

// Skill scripts ship as source (skills/**/*.mjs) and are invoked with node
// directly, so a syntax error there only shows up when the skill runs.
const skillsDir = path.join(root, 'skills')
const skillScripts = fs.existsSync(skillsDir) ? walk(skillsDir).filter((file) => file.endsWith('.mjs')) : []
for (const file of skillScripts) {
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (checked.status !== 0) {
    const lines = `${checked.stderr || ''}\n${checked.stdout || ''}`.split('\n').map((line) => line.trim()).filter(Boolean)
    const detail = lines.find((line) => line.includes('SyntaxError')) || lines[lines.length - 1] || 'syntax error'
    problems.push(`${path.relative(root, file).replace(/\\/g, '/')}: ${detail}`)
  }
}

// The client bundle is evaluated as plain script text by the host renderer: a
// syntax error there only shows up as a blank panel, never in the loader, so
// parse it here.
const clientEntry = manifest.exports && manifest.exports['./client']
if (typeof clientEntry === 'string' && clientEntry.endsWith('.js')) {
  try {
    new vm.Script(fs.readFileSync(path.join(root, clientEntry), 'utf8'), { filename: clientEntry })
  } catch (error) {
    problems.push(`${clientEntry}: ${error.message}`)
  }
}

// The host reads meta.title / meta.description from every locale file; an empty
// title renders a nameless panel entry instead of failing loudly.
const localeDir = path.join(root, 'locale')
const localeFiles = fs.existsSync(localeDir) ? fs.readdirSync(localeDir).filter((name) => name.endsWith('.json')) : []
for (const name of localeFiles) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(localeDir, name), 'utf8'))
    const meta = data && data.meta
    if (!meta || typeof meta.title !== 'string' || meta.title.trim() === '') problems.push(`locale/${name}: meta.title is empty`)
    if (!meta || typeof meta.description !== 'string' || meta.description.trim() === '') problems.push(`locale/${name}: meta.description is empty`)
  } catch (error) {
    problems.push(`locale/${name}: ${error.message}`)
  }
}

const entry = manifest.main || './index.js'
const entryPath = path.join(root, entry)
if (!fs.existsSync(entryPath)) problems.push(`package.json main ${entry} is missing`)

const declared = []
const patterns = []
if (manifest.exports && typeof manifest.exports === 'object') {
  for (const value of Object.values(manifest.exports)) {
    if (typeof value !== 'string') continue
    if (value.includes('*')) patterns.push(value)
    else declared.push(value)
  }
}
for (const value of declared) if (!fs.existsSync(path.join(root, value))) problems.push(`package.json exports ${value} is missing`)
for (const pattern of patterns) {
  const star = pattern.indexOf('*')
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  const targetDir = path.join(root, prefix.endsWith('/') ? prefix : path.dirname(prefix))
  const prefixName = prefix.endsWith('/') ? '' : path.basename(prefix)
  const entries = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []
  if (!entries.some((name) => name.startsWith(prefixName) && name.endsWith(suffix))) {
    problems.push(`package.json exports ${pattern} matches no file`)
  }
}

if (problems.length > 0) {
  console.error('unresolved module references:')
  for (const problem of problems) console.error('  - ' + problem)
  process.exit(1)
}

await import(pathToFileURL(entryPath).href)
console.log(`ok: ${modules.length} shipped modules resolve, ${skillScripts.length} skill scripts and ${localeFiles.length} locale files parse, ${entry} imported`)
