/**
 * dsh-yonyou prompt context — injects the current workspace's Yonyou facts and
 * the two memory layers into the model's runtime context.
 *
 * The provider runs synchronously for every assembly, so it only reads local
 * state (bindings, skills ledger, memory files, JWT claims); it never calls the
 * platform.
 *
 * @module dsh-yonyou/prompt
 */

import path from 'node:path'

import { readJson } from './shared.js'

const MEMORY_LIMIT = 500

function workspaceKey(workspace) {
  const normalized = String(workspace).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function clip(text, limit) {
  const value = String(text || '').trim()
  // Count code points, not UTF-16 units: length/slice used to split a surrogate
  // pair (emoji, rare CJK) in half and emit an invalid character.
  const chars = Array.from(value)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : value
}

export function registerEnvironmentContext(ctx, { dataDir, knowledge, memory, openapi, log = () => {} }) {
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (!systemPrompt || typeof systemPrompt.context !== 'function') {
    log('systemPrompt service unavailable; environment facts are not injected')
    return false
  }

  const provider = (context) => {
    try {
      const agent = context && context.agent
      const workspace = agent && agent.session && agent.session.header && agent.session.header.cwd
      if (!workspace) return ''
      const lines = ['## 用友交付环境']

      let binding = null
      try {
        const state = knowledge.bindingStatus(workspace)
        binding = state && state.binding ? state.binding : null
      } catch {
        binding = null
      }

      if (binding) {
        const registry = knowledge.registry ? knowledge.registry() : { packs: {} }
        const byId = new Map()
        for (const pack of Object.values(registry.packs || {})) byId.set(String(pack.baseId), pack)
        const revisions = binding.revisions || {}
        const names = (binding.bases || []).map((id) => {
          const pack = byId.get(String(id))
          const name = pack ? pack.name : '#' + id
          return revisions[String(id)] ? name + ' v' + revisions[String(id)] : name
        })
        const synced = binding.fingerprint === binding.syncedFingerprint
        lines.push(`- 知识库：${names.join('、')}（${synced ? '已同步' : '待同步'}，只检索这些库）`)
      } else {
        lines.push('- 知识库：当前工作区未绑定')
      }

      let skillCount = 0
      // readJson() never throws (missing/corrupt ledger -> undefined), so no catch.
      const data = readJson(path.join(dataDir, 'skills.json'))
      const record = data && data.workspaces ? data.workspaces[workspaceKey(workspace)] : undefined
      skillCount = record && Array.isArray(record.skills) ? record.skills.length : 0
      lines.push(`- 技能：已部署 ${skillCount} 个`)

      let openapiConfigured = false
      try {
        const state = openapi ? openapi.status(workspace) : null
        openapiConfigured = Boolean(state && state.configured)
        if (openapiConfigured) {
          lines.push(
            `- BIP OpenAPI：当前工作区已配置（${state.baseUrl}）。技能需要地址/appKey/appSecret 时不要向用户索要，先调用 \`yonyou_openapi_credentials\`；在 bash 中执行 \`set -a; source "${state.envFile}"; set +a\` 后再运行技能脚本（或把 "$YONYOU_OPENAPI_APP_SECRET" 作为参数传入）；不要把 appSecret 打印到对话或日志。`,
          )
        } else if (skillCount > 0) {
          lines.push('- BIP OpenAPI：当前工作区未配置。技能需要地址/appKey/appSecret 时，请提示用户到「用友交付 → 集成」填写，不要向用户索要 appSecret。')
        }
      } catch {
        openapiConfigured = false
      }

      const user = clip(memory.getUser(), MEMORY_LIMIT)
      const project = clip(memory.getProject(workspace), MEMORY_LIMIT)
      if (user) lines.push('', '### 个人记忆（跨工作区）', user)
      if (project) lines.push('', '### 项目记忆（当前工作区）', project)
      if (!binding && skillCount === 0 && !openapiConfigured && !user && !project) return ''
      return lines.join('\n')
    } catch {
      return ''
    }
  }

  try {
    const disposer = systemPrompt.context({
      name: 'yonyou:environment',
      order: 300,
      interpolate: false,
      text: provider,
    })
    ctx.effect(() => disposer)
    return true
  } catch (error) {
    log('environment context registration failed: ' + error.message)
    return false
  }
}
