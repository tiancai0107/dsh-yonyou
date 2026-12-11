/**
 * Small filesystem helpers shared by the dsh-yonyou service modules.
 *
 * Every module used to carry its own copy of these. Keeping one copy makes the
 * owner-only JSON policy and the Windows path-key normalization consistent
 * across the account store, the knowledge cache, the skill market and the
 * environment-context provider.
 *
 * @module dsh-yonyou/shared
 */

import fs from 'node:fs'
import path from 'node:path'

/** Read and parse a JSON file; `undefined` when it is missing or corrupt. */
export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Replace a JSON file atomically (temp file + rename), 0600, parent created. */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const pending = file + '.tmp-' + process.pid
  fs.writeFileSync(pending, JSON.stringify(value, null, 2), { mode: 0o600 })
  try {
    fs.renameSync(pending, file)
  } catch (error) {
    try {
      fs.rmSync(pending, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    /* chmod is best-effort (Windows) */
  }
}

/**
 * Real context windows (in tokens) of the Yonyou relay models.
 *
 * The platform model metadata (`maxContext` in the active-models record, which
 * the gateway used to forward as `/v1/models` → `context_window`) still says
 * 256000 for every route, but that number is stale and is not enforced: the
 * inference servers behind the DeepSeek and GLM routes accept 1M-token prompts.
 * Measured end to end against `POST /v1/chat/completions` on 2026-12-10:
 *
 *  - deepseek-v4.1-flash / DeepSeek-V4-Pro / GLM-5.3: a 1,048,471-token input
 *    answered (HTTP 200); a 1,058,456-token input was rejected with
 *    "context length (1048576 tokens)".
 *  - deepseek-v4.1-private: a 1,058,458-token input was rejected with
 *    "total context limit 262144" — this route really is 262144 tokens.
 *
 * So the plugin declares 256000 tokens per model by default (`DEFAULT_CONTEXT_WINDOW`,
 * the platform's own maxContext value) and the panel can raise one model at a
 * time up to its real window. 256000 is deliberately *not* the binary 262144:
 * Harness' context meter formats token counts with decimal units, so 262144
 * would read "262K" while every conventional window is discussed as "256K".
 * Declaring 256000 makes the meter and the panel agree on the familiar labels;
 * the few thousand tokens lost to the decimal rounding are irrelevant next to
 * the 32K granularity of the tiers. Only models whose real window is below 1M
 * get an entry in `CONTEXT_WINDOWS`. If the platform ever fixes `maxContext`,
 * `/v1/models` and the harness meter both follow these tables, so keep them in
 * sync with the relay.
 */
export const DEFAULT_CONTEXT_WINDOW = 256000

/**
 * Selectable ceilings for the plugin's model API, largest first. The panel
 * renders the tiers at or below a model's real window as one segmented control
 * per model; the selected value caps that model's declared window. The values
 * are decimal so Harness' meter renders them as the familiar 1M…32K labels.
 */
export const CONTEXT_WINDOW_TIERS = [1000000, 512000, 256000, 128000, 64000, 32000]

/** Relay model ids whose real window is below 1M. */
const CONTEXT_WINDOWS = new Map([
  ['deepseek-v4.1-private', 262144],
  // Legacy id used by the offline static catalog for the same private route.
  ['deepseek-v4.1-p', 262144],
])

/** Whether `value` is one of the ceilings the panel offers. */
export function isContextWindowTier(value) {
  return CONTEXT_WINDOW_TIERS.includes(Number(value))
}

/**
 * Keep only the valid entries of a `contextWindows` config map
 * (`{ [modelId]: tier }`). Invalid tiers are dropped so a hand-edited config
 * falls back to the default ceiling instead of poisoning the meter.
 */
export function normalizeContextWindows(value) {
  const result = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [modelId, tier] of Object.entries(value)) {
    if (!modelId || modelId === '__proto__' || !isContextWindowTier(tier)) continue
    result[modelId] = Number(tier)
  }
  return result
}

/**
 * Context window the harness should assume for one relay model id.
 *
 * `contextWindows` is the panel-managed per-model map (config `contextWindows`).
 * Without an entry the model declares {@link DEFAULT_CONTEXT_WINDOW} (256000
 * tokens, shown as 256K); a selected tier only lowers that model's real window,
 * never raises it above what the relay accepts.
 */
export function contextWindowOf(modelId, contextWindows) {
  const real = CONTEXT_WINDOWS.get(modelId) || 1048576
  const selected = contextWindows && typeof contextWindows === 'object' ? Number(contextWindows[modelId]) : NaN
  const ceiling = isContextWindowTier(selected) ? selected : DEFAULT_CONTEXT_WINDOW
  return Math.min(real, ceiling)
}
