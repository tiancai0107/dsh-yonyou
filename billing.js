/**
 * dsh-yonyou billing — balance, usage, budget applications and relay unblock.
 *
 * Mirrors the YonyouBridge "额度与用量" page:
 *   GET  /api/admin/billing/balance          (works for the signed-in user)
 *   GET  /api/billing/business
 *   GET  /api/billing/context
 *   GET  /api/billing/my-usage?days&page&size
 *   GET  /api/billing/recharge-requests/mine
 *   POST /api/billing/recharge-requests      {amount,purposeCategory,reason,code}
 *   POST /api/billing/recharge-requests/send-code
 *   POST /api/billing/recharge-requests/{id}/cancel
 *   GET  /api/auth/relay-block/status
 *   POST /api/auth/relay-block/unblock-requests {reason}
 *
 * @module dsh-yonyou/billing
 */

export const PURPOSE_CATEGORIES = [
  { value: 'DEVELOPMENT', label: '研发' },
  { value: 'IMPLEMENTATION', label: '实施' },
  { value: 'PROJECT_MANAGEMENT', label: '项目管理' },
]

export function createBilling({ session, log = () => {} }) {
  async function safe(name, action) {
    try {
      return { ok: true, data: await action() }
    } catch (error) {
      log('billing ' + name + ' failed: ' + error.message)
      return { ok: false, error: error.message }
    }
  }

  async function summary() {
    const [balance, business, context, usage, requests, profile, relayBlock] = await Promise.all([
      safe('balance', () => session.apiJson('/api/admin/billing/balance')),
      safe('business', () => session.apiJson('/api/billing/business')),
      safe('context', () => session.apiJson('/api/billing/context')),
      safe('usage', () => session.apiJson('/api/billing/my-usage?days=30&page=0&size=50')),
      safe('requests', () => session.apiJson('/api/billing/recharge-requests/mine?page=0&size=10')),
      safe('profile', () => session.apiJson('/api/profile')),
      safe('relay-block', () => session.apiJson('/api/auth/relay-block/status')),
    ])
    const profileData = profile.ok && profile.data ? profile.data : {}
    return {
      balance: balance.ok ? balance.data : null,
      business: business.ok ? business.data : null,
      context: context.ok ? context.data : null,
      usage: usage.ok ? usage.data : null,
      requests: requests.ok ? requests.data : null,
      relayBlock: relayBlock.ok ? relayBlock.data : null,
      profile: {
        email: typeof profileData.email === 'string' ? profileData.email : '',
        rechargeVerificationRequired: profileData.rechargeVerificationRequired !== false,
        rechargeTenantCheckRequired: profileData.rechargeTenantCheckRequired === true,
      },
      purposes: PURPOSE_CATEGORIES,
      errors: [balance, business, context, usage, requests, profile, relayBlock].filter((entry) => !entry.ok).map((entry) => entry.error),
    }
  }

  function sendCode() {
    return session.apiJson('/api/billing/recharge-requests/send-code', { method: 'POST', body: '{}' })
  }

  function apply({ amount = null, purposeCategory, reason, code = null } = {}) {
    const numeric = amount === null || amount === undefined || amount === '' ? null : Number(amount)
    if (numeric !== null && (!Number.isFinite(numeric) || numeric <= 0)) throw new Error('申请金额格式不正确')
    if (!purposeCategory) throw new Error('请选择申请用途分类')
    const text = String(reason || '').trim()
    const meaningful = Array.from(text).filter((char) => !/[\s\p{Z}]/u.test(char)).length
    if (meaningful <= 10 || Array.from(text).length > 500) throw new Error('申请原因无效：需至少 11 个有效字符，且总长度不超过 500 字符')
    return session.apiJson('/api/billing/recharge-requests', {
      method: 'POST',
      body: JSON.stringify({ amount: numeric, purposeCategory, reason: text, code: code || null }),
    })
  }

  function cancel(id) {
    if (!id) throw new Error('缺少申请单 id')
    return session.apiJson('/api/billing/recharge-requests/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: '{}' })
  }

  function requestUnblock(reason) {
    const text = String(reason || '').trim()
    if (!text) throw new Error('请填写解封说明')
    if (Array.from(text).length > 500) throw new Error('解封说明不能超过 500 字符')
    return session.apiJson('/api/auth/relay-block/unblock-requests', { method: 'POST', body: JSON.stringify({ reason: text }) })
  }

  return { summary, sendCode, apply, cancel, requestUnblock }
}
