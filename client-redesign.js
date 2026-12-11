/**
 * dsh-yonyou client — "用友交付" settings page + session-view tab.
 *
 * Redesigned presentation layer (branch `redesign/panel-ui`).
 *
 * The behaviour layer — gateway calls, endpoints, state machine, handlers, slot
 * registration, ids/orders/labels and localStorage keys — is kept as it was in
 * the retired `client.js`; only the presentation layer is rebuilt:
 *
 *   - one token-driven design system (spacing / radius / type / state layers)
 *     declared in the component-local `<style>` below and consumed by `.yy-*`
 *     classes, instead of per-element inline styles;
 *   - an app shell with a branded header, a keyboard-operable tablist and a
 *     scrollable page column shared by the settings page and the session view;
 *   - cards with header / body / footer, 44px rows, chips for state, skeleton
 *     loading, empty states, retryable error banners and dismissible notices;
 *   - 150–220ms ease-out motion, disabled under `prefers-reduced-motion`;
 *   - custom prefix-namespaced controls (switch included), per DSH practice of
 *     not importing the Harness client primitives.
 *
 * Colours come only from DSH `--dsw-alias-*` / `--dsw-specific-*` tokens, so
 * both light and dark themes follow the host automatically.
 */
window.__ModuleLoader__.load({
  id: 'dsh-yonyou',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'dsh-yonyou-settings'
    const DEFAULT_GATEWAY = 'http://127.0.0.1:8735'
    // The Host half publishes the loopback address the gateway actually bound:
    // 8735 is only a default and the listener rolls forward when it is taken.
    // The injected global covers the first document load, the same-origin
    // endpoint covers reloads that skip index injection (SPA, HMR rebuild).
    const GATEWAY_GLOBAL = '__DSH_YONYOU_GATEWAY__'
    const GATEWAY_ENDPOINT = '/yonyou/gateway.json'
    const WORKSPACE_KEY = 'dsh-yonyou.workspace'
    // Mirrors shared.js CONTEXT_WINDOW_TIERS and the real windows there: the
    // browser bundle cannot import the Node module. Per-model selections are
    // saved as config `contextWindows` (`{ modelId: tier }`). The tier values
    // are decimal on purpose: Harness' meter formats decimal units, so 256000
    // reads "256K" while 262144 would read "262K".
    const CONTEXT_WINDOW_TIERS = [1000000, 512000, 256000, 128000, 64000, 32000]
    // Mirrors shared.js DEFAULT_CONTEXT_WINDOW: without a saved per-model choice
    // every model declares 256000 tokens, a touch below the real windows so the
    // meter and this panel show the same familiar 256K label.
    const DEFAULT_CONTEXT_WINDOW = 256000
    const CONTEXT_WINDOW_REAL = { 'deepseek-v4.1-private': 262144, 'deepseek-v4.1-p': 262144 }
    // Mirrors adapter.js STATIC_MODELS for the signed-out fallback.
    const KNOWN_MODELS = [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'DeepSeek-V4-Pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-v4.1-private', name: 'DeepSeek V4.1 私有安全' },
      { id: 'GLM-5.3', name: 'GLM-5.3' },
    ]
    // Format a tier exactly like Harness' context meter does: decimal units,
    // rounding at 100 and above, so 256000 reads "256K" and 1000000 reads
    // "1M". Keeping both labels identical avoids the impression that the panel
    // is missing the window the meter reports.
    const tierLabel = (tier) => {
      const scaled = (value) => (value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
      return tier < 1e6 ? scaled(tier / 1e3) + 'K' : scaled(tier / 1e6) + 'M'
    }
    // The tiers worth offering for one model: above its real window a tier is a
    // no-op, so the control only shows 32K…1M (private routes stop at 256K).
    const tiersForModel = (modelId) => {
      const real = CONTEXT_WINDOW_REAL[modelId] || 1048576
      return CONTEXT_WINDOW_TIERS.filter((tier) => tier <= real)
    }

    let BASE = DEFAULT_GATEWAY
    let gatewayReady

    function injectedGateway() {
      try {
        const info = window[GATEWAY_GLOBAL]
        if (info && typeof info.origin === 'string' && info.origin) return info.origin
      } catch {
        /* no injected global on this page load */
      }
      return ''
    }

    /** Resolve the gateway origin once; every later call reuses that promise. */
    function discoverGateway() {
      if (gatewayReady) return gatewayReady
      const injected = injectedGateway()
      if (injected) {
        BASE = injected
        gatewayReady = Promise.resolve(injected)
        return gatewayReady
      }
      gatewayReady = fetch(GATEWAY_ENDPOINT, { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((info) => {
          if (info && typeof info.origin === 'string' && info.origin) BASE = info.origin
          return BASE
        })
        .catch(() => BASE)
      return gatewayReady
    }

    /* ============================== design system ============================== */

    const CSS = `
.yy-root {
  --yy-bg: var(--dsw-alias-bg-base);
  --yy-surface: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  --yy-surface-2: var(--dsw-alias-bg-layer-1);
  --yy-surface-3: var(--dsw-alias-bg-layer-3);
  --yy-stroke: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  --yy-stroke-2: var(--dsw-alias-border-l3);
  --yy-text: var(--dsw-alias-label-primary);
  --yy-text-2: var(--dsw-alias-label-secondary);
  --yy-text-3: var(--dsw-alias-label-tertiary);
  --yy-accent: var(--dsw-alias-state-business-primary);
  --yy-accent-soft: var(--dsw-alias-state-business-tertiary);
  --yy-danger: var(--dsw-alias-state-error-primary);
  --yy-ok: var(--dsw-alias-state-success-primary);
  --yy-warn: var(--dsw-alias-state-warn-primary);
  --yy-hover: var(--dsw-alias-interactive-bg-hover);
  --yy-active: var(--dsw-alias-interactive-bg-active);
  --yy-focus: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  --yy-ink: var(--dsw-alias-button-primary-fill);
  --yy-on-ink: var(--dsw-alias-bg-base);
  --yy-font: var(--dsw-font-family, inherit);
  --yy-mono: var(--ds-font-family-code, monospace);
  --yy-r-xs: var(--dsw-radius-xs, 4px);
  --yy-r-sm: var(--dsw-radius-sm, 8px);
  --yy-r-md: var(--dsw-radius-md, 12px);
  --yy-r-lg: var(--dsw-radius-lg, 16px);
  --yy-r-xl: var(--dsw-radius-xl, 20px);
  --yy-dur: 180ms;
  --yy-ease: cubic-bezier(0.4, 0, 0.2, 1);
  /* Width of the right-side detail column, outside the list card (see .yy-tab-layout). */
  --yy-detail-size: 460px;

  container-type: inline-size;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--yy-bg);
  color: var(--yy-text);
  font-family: var(--yy-font);
  font-size: 13px;
  line-height: 1.45;
  text-align: left;
  box-sizing: border-box;
}
.yy-root *, .yy-root *::before, .yy-root *::after { box-sizing: border-box; }
.yy-root :focus-visible {
  outline: 2px solid var(--yy-focus);
  outline-offset: 2px;
}
/* The only page scroller of the app frame: it starts below the header, so every
   tab scrolls inside the tab area and the scrollbar never covers the header. */
.yy-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: auto;
  position: relative;
}
/* Tabs that own the whole tab area lock the scrollport: nothing scrolls here,
   only the inner regions of the page do (e.g. the 技能 rows). */
.yy-scroll--locked {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* ------------------------ conversation view takeover ----------------------- */
/* The session-view shell lets a view claim the chat surface with the
   data-conversation-composer-overlay DOM contract: the view then gets an
   exact-height, clipping slot and owns every scroller inside it. */
.yy-root--convview {
  height: 100%;
  min-height: 0;
}
/* No chat UI behind the plugin view: the session composer / status seat is
   dropped while one of our views is mounted. */
body:has(.yy-root--convview) [data-composer-seat] {
  display: none !important;
}
.yy-header {
  flex: none;
  position: relative;
  z-index: 20;
  background: color-mix(in srgb, var(--yy-bg) 88%, transparent);
  backdrop-filter: blur(14px);
}
.yy-page {
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 18px clamp(16px, 3.2vw, 40px) 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* ------------------------------- app header ------------------------------- */
.yy-appbar {
  position: relative;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 12px clamp(16px, 3.2vw, 40px) 10px;
  border-bottom: 0.5px solid var(--yy-stroke);
  background: color-mix(in srgb, var(--yy-bg) 88%, transparent);
  backdrop-filter: blur(14px);
}
.yy-brand {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.yy-brand__mark {
  width: 38px;
  height: 38px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 12px;
  /* Transparent tile: the Y follows the surrounding text colour so it stays
   * legible on both the light and the dark appearance. */
  color: var(--yy-text);
  background: transparent;
  border: 0;
}
.yy-brand__text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.yy-brand__title {
  font-size: 15px;
  font-weight: 600;
  line-height: 20px;
  letter-spacing: 0.01em;
  white-space: nowrap;
  color: var(--yy-text);
}
.yy-brand__sub {
  font-size: 10.5px;
  line-height: 14px;
  letter-spacing: 0.04em;
  color: var(--yy-text-3);
  white-space: nowrap;
}
.yy-context {
  flex: 1 1 260px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.yy-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-left: auto;
}

/* --------------------------------- tab bar -------------------------------- */
.yy-tabsbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px clamp(16px, 3.2vw, 40px) 0;
  border-bottom: 0.5px solid var(--yy-stroke);
}
.yy-tabs {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 2px 0 8px;
  scrollbar-width: none;
}
.yy-tabs::-webkit-scrollbar { display: none; }
.yy-tab {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  flex: none;
  position: relative;
  z-index: 1;
  border: 0.5px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--yy-text-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--yy-dur) var(--yy-ease), background-color var(--yy-dur) var(--yy-ease),
    border-color var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-tab:hover:not([aria-selected='true']) {
    background: var(--yy-hover);
    color: var(--yy-text);
  }
}
.yy-tab[aria-selected='true'] {
  color: var(--yy-text);
  font-weight: 600;
}
.yy-tab__icon { display: inline-flex; opacity: 0.7; }
.yy-tab[aria-selected='true'] .yy-tab__icon { opacity: 1; color: var(--yy-accent); }
.yy-tab--sm { height: 26px; padding: 0 9px; font-size: 12px; gap: 5px; }

.yy-tab__glide {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 0;
  border: 0.5px solid var(--yy-stroke);
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--yy-text) 8%, transparent);
  opacity: 0;
  pointer-events: none;
  transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), width 0.26s cubic-bezier(0.22, 1, 0.36, 1),
    height 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.12s linear;
}
@media (prefers-reduced-motion: reduce) {
  .yy-tab__glide { transition: none; }
}

/* ---------------------------------- cards --------------------------------- */
.yy-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.yy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
  gap: 12px;
  align-items: start;
  min-width: 0;
}
.yy-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--yy-surface);
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-xl);
  overflow: hidden;
}
.yy-card__head {
  display: flex;
  align-items: flex-start;
  gap: 10px 12px;
  flex-wrap: wrap;
  padding: 15px 16px 10px;
}
.yy-card__icon {
  width: 30px;
  height: 30px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 9px;
  color: var(--yy-text-2);
  background: color-mix(in srgb, var(--yy-text) 5%, transparent);
}
.yy-card__heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.yy-card__title {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 14px;
  font-weight: 600;
  line-height: 21px;
  color: var(--yy-text);
}
.yy-card__desc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--yy-text-3);
  text-wrap: pretty;
}
.yy-card__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: none;
}
.yy-card__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 0 16px 14px;
}
.yy-card__body--flush { padding: 0 0 4px; }
.yy-card__footer {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-top: 0.5px solid var(--yy-stroke);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
}
.yy-card__footnote {
  margin: 0;
  font-size: 11px;
  line-height: 17px;
  color: var(--yy-text-3);
  text-wrap: pretty;
}

/* ------------------------------- rows & lists ------------------------------ */
.yy-list { display: flex; flex-direction: column; min-width: 0; }
.yy-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 42px;
  padding: 9px 16px;
  border-top: 0.5px solid var(--yy-stroke);
  font-size: 12.5px;
  color: var(--yy-text);
}
.yy-row:first-child { border-top: 0; }
.yy-row__label {
  flex: none;
  width: 76px;
  color: var(--yy-text-3);
  font-size: 11.5px;
  letter-spacing: 0.02em;
}
.yy-row__value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.yy-row--link { cursor: pointer; transition: background-color var(--yy-dur) var(--yy-ease); }
@media (hover: hover) {
  .yy-row--link:hover { background: var(--yy-hover); }
}
.yy-listrow {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 9px 16px;
  border-top: 0.5px solid var(--yy-stroke);
  font-size: 12.5px;
  color: var(--yy-text);
}
.yy-listrow:first-child { border-top: 0; }
.yy-listrow--link { cursor: pointer; transition: background-color var(--dsw-transition-duration, 150ms) var(--yy-ease); }
@media (hover: hover) {
  .yy-listrow--link:hover { background: var(--yy-hover); }
}
.yy-listrow__main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.yy-listrow__title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
  font-weight: 500;
  line-height: 19px;
}
.yy-listrow__meta {
  display: block;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--yy-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.yy-listrow__icon {
  width: 24px;
  flex: none;
  text-align: center;
  font-size: 15px;
  line-height: 20px;
}
.yy-num {
  flex: none;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--yy-text-2);
  font-size: 12px;
  white-space: nowrap;
}
.yy-col-date { flex: none; width: 84px; color: var(--yy-text-3); font-size: 11.5px; }
.yy-col-tokens { flex: none; width: 96px; text-align: right; }
.yy-col-money { flex: none; width: 84px; text-align: right; }
.yy-divider { height: 0.5px; background: var(--yy-stroke); }
.yy-muted { color: var(--yy-text-3); font-size: 11.5px; line-height: 17px; }
.yy-mono { font-family: var(--yy-mono); font-size: 11.5px; }
.yy-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.yy-spacer { flex: 1 1 auto; min-width: 8px; }
.yy-hint { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--yy-text-3); }
.yy-text { margin: 0; font-size: 12.5px; line-height: 19px; }

/* --------------------------------- buttons -------------------------------- */
.yy-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  flex: none;
  border: 0.5px solid var(--yy-stroke-2);
  border-radius: var(--yy-r-sm);
  background: transparent;
  color: var(--yy-text);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: background-color var(--yy-dur) var(--yy-ease), border-color var(--yy-dur) var(--yy-ease),
    color var(--yy-dur) var(--yy-ease), opacity var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-btn:hover:not([disabled]) { background: var(--yy-hover); }
}
.yy-btn:active:not([disabled]) { background: var(--yy-active); }
.yy-btn[disabled] { opacity: 0.45; cursor: not-allowed; }
.yy-btn--primary {
  background: var(--yy-ink);
  border-color: var(--yy-ink);
  color: var(--yy-on-ink);
}
@media (hover: hover) {
  .yy-btn--primary:hover:not([disabled]) {
    background: var(--dsw-alias-button-primary-hover);
    border-color: var(--dsw-alias-button-primary-hover);
  }
}
.yy-btn--accent {
  background: var(--yy-accent);
  border-color: var(--yy-accent);
  color: var(--dsw-alias-label-on-color);
}
@media (hover: hover) {
  .yy-btn--accent:hover:not([disabled]) {
    background: color-mix(in srgb, var(--yy-accent) 86%, var(--yy-text));
    border-color: color-mix(in srgb, var(--yy-accent) 86%, var(--yy-text));
  }
}
.yy-btn--quiet { border-color: transparent; color: var(--yy-text-2); }
@media (hover: hover) {
  .yy-btn--quiet:hover:not([disabled]) { color: var(--yy-text); }
}
.yy-btn--danger {
  color: var(--yy-danger);
  border-color: color-mix(in srgb, var(--yy-danger) 32%, transparent);
}
@media (hover: hover) {
  .yy-btn--danger:hover:not([disabled]) {
    background: color-mix(in srgb, var(--yy-danger) 9%, transparent);
    border-color: color-mix(in srgb, var(--yy-danger) 48%, transparent);
  }
}
.yy-btn--sm { height: 26px; padding: 0 9px; font-size: 12px; gap: 5px; border-radius: var(--yy-r-sm); }
.yy-btn--icon { width: 32px; padding: 0; }
.yy-btn--icon.yy-btn--sm { width: 26px; }

/* ----------------------------- chips & badges ----------------------------- */
.yy-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border: 0.5px solid var(--yy-stroke-2);
  border-radius: 999px;
  color: var(--yy-text-2);
  background: transparent;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}
.yy-chip--ok {
  color: var(--yy-ok);
  border-color: color-mix(in srgb, var(--yy-ok) 35%, transparent);
  background: color-mix(in srgb, var(--yy-ok) 9%, transparent);
}
.yy-chip--warn {
  color: var(--yy-warn);
  border-color: color-mix(in srgb, var(--yy-warn) 35%, transparent);
  background: color-mix(in srgb, var(--yy-warn) 10%, transparent);
}
.yy-chip--bad {
  color: var(--yy-danger);
  border-color: color-mix(in srgb, var(--yy-danger) 32%, transparent);
  background: color-mix(in srgb, var(--yy-danger) 8%, transparent);
}
.yy-chip--accent {
  color: var(--yy-accent);
  border-color: color-mix(in srgb, var(--yy-accent) 38%, transparent);
  background: color-mix(in srgb, var(--yy-accent) 10%, transparent);
}
.yy-chip--idle { color: var(--yy-text-3); border-color: var(--yy-stroke); }
.yy-chip--strong { color: var(--yy-text); border-color: var(--yy-stroke-2); }
.yy-chip__dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.yy-chip--action {
  appearance: none;
  cursor: pointer;
  font: inherit;
  font-size: 11px;
  line-height: 1;
  transition: background-color var(--yy-dur) var(--yy-ease), border-color var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-chip--action:hover { background: color-mix(in srgb, currentColor 16%, transparent); }
}

/* --------------------------------- fields --------------------------------- */
.yy-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.yy-field__label {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--yy-text-2);
}
.yy-field__hint {
  font-size: 11px;
  line-height: 16px;
  color: var(--yy-text-3);
  text-wrap: pretty;
}
.yy-field__error { font-size: 11px; line-height: 16px; color: var(--yy-danger); }
.yy-input,
.yy-select,
.yy-textarea {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  height: 36px;
  padding: 0 10px;
  border: 0.5px solid var(--yy-stroke-2);
  border-radius: var(--yy-r-sm);
  background: var(--yy-surface-2);
  color: var(--yy-text);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  outline: none;
  transition: border-color var(--yy-dur) var(--yy-ease), box-shadow var(--yy-dur) var(--yy-ease);
}
.yy-textarea { height: auto; padding: 8px 10px; resize: vertical; min-height: 92px; }
.yy-input::placeholder,
.yy-textarea::placeholder { color: var(--yy-text-3); }
.yy-input:focus-visible,
.yy-select:focus-visible,
.yy-textarea:focus-visible {
  outline: none;
  border-color: var(--yy-focus);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--yy-focus) 16%, transparent);
}
.yy-input[readonly] { background: var(--yy-surface-3); color: var(--yy-text-3); }
.yy-select { padding-right: 6px; }
.yy-select--sm { height: 32px; font-size: 12px; }
.yy-select--wide { max-width: 420px; }
.yy-check {
  width: 15px;
  height: 15px;
  flex: none;
  margin: 2px 0 0;
  accent-color: var(--yy-accent);
  cursor: pointer;
}
.yy-check:disabled { cursor: not-allowed; opacity: 0.5; }
.yy-search {
  position: relative;
  flex: 1 1 220px;
  min-width: 150px;
  display: flex;
  align-items: center;
}
.yy-search__icon {
  position: absolute;
  left: 10px;
  display: inline-flex;
  color: var(--yy-text-3);
  pointer-events: none;
}
.yy-search .yy-input { padding-left: 32px; }

/* -------------------------------- switch ---------------------------------- */
.yy-switch {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--yy-text-2);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  flex: none;
  border-radius: var(--yy-r-sm);
  transition: color var(--yy-dur) var(--yy-ease);
}
.yy-switch__track {
  position: relative;
  width: 30px;
  height: 17px;
  flex: none;
  border-radius: 999px;
  background: var(--yy-stroke-2);
  transition: background-color var(--yy-dur) var(--yy-ease);
}
.yy-switch__track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--yy-text) 24%, transparent);
  transition: transform var(--yy-dur) var(--yy-ease);
}
.yy-switch.is-on { color: var(--yy-text); }
.yy-switch.is-on .yy-switch__track { background: var(--yy-accent); }
.yy-switch.is-on .yy-switch__track::after { transform: translateX(13px); }
@media (hover: hover) {
  .yy-switch:hover:not([disabled]) .yy-switch__track { background: var(--yy-stroke-2); }
  .yy-switch.is-on:hover:not([disabled]) .yy-switch__track { background: color-mix(in srgb, var(--yy-accent) 84%, var(--yy-text)); }
}
.yy-switch[disabled] { opacity: 0.5; cursor: not-allowed; }

/* ------------------------------ banners ----------------------------------- */
.yy-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-md);
  background: var(--yy-surface);
  color: var(--yy-text);
  font-size: 12.5px;
  line-height: 19px;
  animation: yy-fade-in var(--yy-dur) var(--yy-ease) both;
}
.yy-banner__icon { display: inline-flex; flex: none; margin-top: 1px; color: var(--yy-text-3); }
.yy-banner__body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.yy-banner__title { font-weight: 600; font-size: 12.5px; }
.yy-banner__text { color: var(--yy-text-2); overflow-wrap: anywhere; }
.yy-banner__actions { display: flex; align-items: center; gap: 6px; flex: none; }
.yy-banner--error {
  color: var(--yy-danger);
  border-color: color-mix(in srgb, var(--yy-danger) 30%, transparent);
  background: color-mix(in srgb, var(--yy-danger) 6%, transparent);
}
.yy-banner--error .yy-banner__icon { color: var(--yy-danger); }
.yy-banner--error .yy-banner__text { color: var(--yy-danger); }
.yy-banner--notice { background: color-mix(in srgb, var(--yy-text) 3%, transparent); }

/* ------------------------------- toast ------------------------------------ */
/* Save confirmation: a grey-white card sliding in from the tab's top-right. */
.yy-toast {
  /* Anchored to the tab page's scrollport, not to the viewport: the host page
     never scrolls on tabs that lock the scrollport, so this is the tab's
     top-right corner — outside the skills card, in every host. */
  position: absolute;
  /* Aligned with the skills card's top edge on a wide page; on a narrow page the
     card fills the tab, so the toast keeps to the tab strip just above it. */
  top: 44px;
  right: clamp(12px, 1.6vw, 24px);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 180px;
  max-width: min(420px, calc(100vw - 36px));
  padding: 10px 10px 10px 12px;
  border-radius: 10px;
  background: #f1f2f4;
  color: #16181d;
  font-size: 12.5px;
  line-height: 18px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3), 0 3px 8px rgba(0, 0, 0, 0.16);
  animation: yy-toast-in 240ms var(--yy-ease) both;
}
.yy-toast__icon { display: inline-flex; flex: none; color: #16181d; }
.yy-toast__text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.yy-toast__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: 2px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #5b6472;
  cursor: pointer;
  flex: none;
}
.yy-toast__close:hover { background: rgba(22, 24, 29, 0.08); color: #16181d; }
/* Narrow page: no gutter beside the card, so the shell docks the toast into the
   tab strip instead of the tab scrollport. */
.yy-toast--bar {
  top: auto;
  bottom: 4px;
  right: clamp(12px, 1.6vw, 24px);
}
@keyframes yy-toast-in {
  from { opacity: 0; transform: translateX(110%); }
  to { opacity: 1; transform: translateX(0); }
}

/* --------------------------- empty / loading ------------------------------- */
.yy-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 28px 18px 30px;
  text-align: center;
}
.yy-empty__icon {
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  margin-bottom: 4px;
  border-radius: 12px;
  color: var(--yy-text-3);
  background: color-mix(in srgb, var(--yy-text) 5%, transparent);
}
.yy-empty__title { font-size: 13px; font-weight: 500; color: var(--yy-text-2); }
.yy-empty__desc { max-width: 340px; font-size: 11.5px; line-height: 17px; color: var(--yy-text-3); }
.yy-spin {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, currentColor 22%, transparent);
  border-top-color: currentColor;
  animation: yy-rotate 0.7s linear infinite;
}
.yy-skel { display: flex; flex-direction: column; gap: 9px; padding: 14px 16px 16px; }
.yy-skel__line {
  height: 11px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-skeleton);
  animation: yy-pulse 1.4s ease-in-out infinite;
}
.yy-skel__line--title { height: 13px; width: 34%; }
.yy-skel__line--long { width: 82%; }
.yy-skel__line--mid { width: 62%; }
.yy-skel__line--short { width: 46%; }

/* -------------------------------- metrics --------------------------------- */
.yy-balance { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
.yy-balance__amount {
  font-size: 30px;
  line-height: 36px;
  font-weight: 600;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--yy-text);
}
.yy-balance__caption { font-size: 11.5px; color: var(--yy-text-3); }
.yy-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 128px), 1fr));
  gap: 8px;
  min-width: 0;
}
.yy-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 9px 11px;
  border-radius: var(--yy-r-md);
  background: color-mix(in srgb, var(--yy-text) 4%, transparent);
}
.yy-stat__label { font-size: 11px; line-height: 16px; color: var(--yy-text-3); }
.yy-stat__value {
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* -------------------------------- segmented -------------------------------- */
.yy-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  padding: 2px;
  border: 0.5px solid var(--yy-stroke);
  border-radius: 999px;
  background: color-mix(in srgb, var(--yy-text) 4%, transparent);
  overflow-x: auto;
  scrollbar-width: none;
}
.yy-seg::-webkit-scrollbar { display: none; }
.yy-seg__item {
  appearance: none;
  height: 26px;
  padding: 0 12px;
  flex: none;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--yy-text-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--yy-dur) var(--yy-ease), color var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-seg__item:hover:not([aria-pressed='true']) { color: var(--yy-text); }
}
.yy-seg__item[aria-pressed='true'] {
  background: color-mix(in srgb, var(--yy-accent) 22%, var(--yy-surface));
  color: var(--yy-text);
  box-shadow:
    inset 0 0 0 0.5px color-mix(in srgb, var(--yy-accent) 38%, transparent),
    0 1px 2px color-mix(in srgb, var(--yy-text) 10%, transparent);
}
/* Keep the legacy selector for older builds that mark selection with aria-selected. */
.yy-seg__item[aria-selected='true'] {
  background: color-mix(in srgb, var(--yy-accent) 22%, var(--yy-surface));
  color: var(--yy-text);
  box-shadow:
    inset 0 0 0 0.5px color-mix(in srgb, var(--yy-accent) 38%, transparent),
    0 1px 2px color-mix(in srgb, var(--yy-text) 10%, transparent);
}
.yy-pill {
  appearance: none;
  height: 22px;
  padding: 0 9px;
  flex: none;
  border: 0.5px solid var(--yy-stroke-2);
  border-radius: 999px;
  background: transparent;
  color: var(--yy-text-2);
  font: inherit;
  font-size: 11.5px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--yy-dur) var(--yy-ease), color var(--yy-dur) var(--yy-ease),
    border-color var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-pill:hover:not(.is-on) { background: var(--yy-hover); color: var(--yy-text); }
}
.yy-pill.is-on {
  background: var(--yy-text);
  border-color: var(--yy-text);
  color: var(--yy-bg);
}

/* ------------------------------- utilities -------------------------------- */
.yy-icon { display: inline-flex; flex: none; }
.yy-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 0.5px solid var(--yy-stroke);
}
.yy-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.yy-formgrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
  gap: 10px;
  align-items: end;
  min-width: 0;
}
.yy-scope { display: flex; flex-direction: column; min-width: 0; }
.yy-scope > .yy-section-head { padding: 10px 16px 4px; }
.yy-card__body--flush-stack { padding: 0; gap: 0; }
.yy-listrow--stacked { flex-wrap: nowrap; align-items: center; }
.yy-listrow--stacked > .yy-btn { margin-left: auto; }
.yy-chat-panel { display: flex; flex-direction: column; gap: 12px; }
.yy-enter { animation: yy-fade-in 200ms var(--yy-ease) both; }
.yy-error-text { white-space: pre-wrap; font-family: var(--yy-mono); font-size: 11.5px; color: var(--yy-danger); }
.yy-section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--yy-text-3);
}
.yy-import {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 0.5px dashed var(--yy-stroke-2);
  border-radius: var(--yy-r-md);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
}

/* ------------------------- skills tab & detail drawer ----------------------- */
/* The 技能 tab owns the viewport: its page no longer scrolls, only the rows
   inside the list card do. The detail drawer is the second column of the tab
   layout — a sibling of the list card, never inside it — so scrolling rows can
   never drag it along, and it can never drift over the app bar / tabs bar. */
.yy-page--skills {
  flex: 1 1 auto;
  min-height: 0;
  padding-bottom: 18px;
  overflow: hidden;
}
.yy-page--skills > .yy-tab-layout {
  flex: 1;
  min-height: 0;
  align-items: stretch;
  grid-template-rows: minmax(0, 1fr);
}
.yy-page--skills > .yy-tab-layout > [role="tabpanel"] { min-height: 0; overflow: hidden; }
/* Embedded in the conversation view the tab panel is a Card; let it fill. */
.yy-page--skills > .yy-tab-layout > [role="tabpanel"] > .yy-card { flex: 1; min-height: 0; }
.yy-page--skills > .yy-tab-layout > [role="tabpanel"] > .yy-card > .yy-card__body {
  flex: 1;
  min-height: 0;
}
.yy-skills-editor { display: flex; flex-direction: column; gap: 8px; flex: 1 1 auto; min-height: 0; }
.yy-skills-editor > .yy-card { flex: 1 1 auto; min-height: 0; }
.yy-skills-editor .yy-card__body { flex: 1 1 auto; min-height: 0; }
.yy-skills-pane { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.yy-skills-editor .yy-enter { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
/* The only scrolling region of the tab: the market / downloaded rows. */
.yy-skills-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
/* Pinned to the card bottom: it must not travel with the number of rows. */
.yy-skills-editor .yy-card__footnote {
  flex: 0 0 auto;
  border-top: 0.5px solid var(--yy-stroke);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
}

.yy-tab-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: 16px;
  min-width: 0;
}
.yy-tab-layout--aside {
  grid-template-columns: minmax(0, 1fr) var(--yy-detail-size);
  align-items: stretch;
}
/* Widen the page only while the second column is present. */
.yy-page--skills-detail { max-width: 1680px; }
.yy-detail-aside {
  z-index: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.yy-detail-aside__panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  max-height: 100%;
  min-height: 0;
}
/* Full column height: the drawer body scrolls on its own. */
.yy-detail-aside__panel > .yy-drawer { height: 100%; }
.yy-drawer {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: 100%;
  min-width: 0;
  overflow: hidden;
  background: var(--yy-surface);
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-lg);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.16);
  animation: yy-drawer-in 200ms var(--yy-ease) both;
}
.yy-drawer__head {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 10px 12px;
  min-width: 0;
  padding: 18px 20px 14px;
  border-bottom: 0.5px solid var(--yy-stroke);
}
.yy-drawer__icon {
  width: 38px;
  height: 38px;
  flex: none;
  display: grid;
  place-items: center;
  font-size: 20px;
  line-height: 1;
  border-radius: 11px;
  background: color-mix(in srgb, var(--yy-text) 5%, transparent);
}
.yy-drawer__heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.yy-drawer__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 23px;
  color: var(--yy-text);
  overflow-wrap: anywhere;
}
.yy-drawer__chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.yy-drawer__close {
  appearance: none;
  flex: none;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0.5px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--yy-text-3);
  cursor: pointer;
  transition: background-color var(--yy-dur) var(--yy-ease), color var(--yy-dur) var(--yy-ease);
}
@media (hover: hover) {
  .yy-drawer__close:hover { color: var(--yy-text); background: var(--yy-hover); }
}
.yy-drawer__body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px 20px 28px;
}
.yy-drawer__desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 19px;
  color: var(--yy-text-2);
  text-wrap: pretty;
  overflow-wrap: anywhere;
}
.yy-drawer__section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.yy-drawer__section-title {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--yy-text);
}
.yy-drawer__metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  min-width: 0;
}
.yy-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 9px 11px;
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-sm);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
}
.yy-metric__label {
  font-size: 10.5px;
  line-height: 15px;
  letter-spacing: 0.03em;
  color: var(--yy-text-3);
  white-space: nowrap;
}
.yy-metric__value {
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
  color: var(--yy-text);
  overflow-wrap: anywhere;
}
.yy-drawer__skills {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-md);
  overflow: hidden;
}
.yy-drawer__skill {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 10px 12px;
  border-top: 0.5px solid var(--yy-stroke);
}
.yy-drawer__skill:first-child { border-top: 0; }
.yy-drawer__skill-head {
  display: flex;
  align-items: center;
  gap: 6px 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.yy-drawer__skill-name {
  min-width: 0;
  font-family: var(--yy-mono);
  font-size: 11.5px;
  line-height: 17px;
  color: var(--yy-text);
  overflow-wrap: anywhere;
}
.yy-drawer__skill-desc {
  font-size: 11.5px;
  line-height: 17px;
  color: var(--yy-text-3);
  overflow-wrap: anywhere;
}
.yy-drawer__empty {
  padding: 16px;
  text-align: center;
  font-size: 12px;
  line-height: 18px;
  color: var(--yy-text-3);
}
.yy-drawer__facts {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-md);
  overflow: hidden;
}
.yy-drawer__fact {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  padding: 8px 12px;
  border-top: 0.5px solid var(--yy-stroke);
}
.yy-drawer__fact:first-child { border-top: 0; }
.yy-drawer__fact-label {
  flex: none;
  width: 58px;
  font-size: 11px;
  line-height: 17px;
  color: var(--yy-text-3);
}
.yy-drawer__fact-value {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  line-height: 17px;
  color: var(--yy-text);
  overflow-wrap: anywhere;
}
.yy-drawer__link { color: var(--yy-accent); text-decoration: none; }
@media (hover: hover) {
  .yy-drawer__link:hover { text-decoration: underline; }
}
.yy-drawer__prompt {
  padding: 10px 12px;
  border: 0.5px solid var(--yy-stroke);
  border-radius: var(--yy-r-md);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
  font-size: 12px;
  line-height: 19px;
  color: var(--yy-text-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.yy-drawer__foot {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 11px 20px;
  border-top: 0.5px solid var(--yy-stroke);
  background: color-mix(in srgb, var(--yy-text) 2.5%, transparent);
}
@keyframes yy-drawer-in {
  from { opacity: 0.5; transform: translateX(28px); }
  to { opacity: 1; transform: none; }
}

@keyframes yy-fade-in {
  from { opacity: 0; transform: translateY(3px); }
  to { opacity: 1; transform: none; }
}
@keyframes yy-rotate { to { transform: rotate(360deg); } }
@keyframes yy-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

/* ------------------------------ responsive -------------------------------- */
@container (max-width: 1200px) {
  /* No room for a side-by-side split: keep both regions inside the tab, the
     list above and the detail below, each in its own bounded scroller. Nothing
     ever overlays the list, so the detail stays fully readable. */
  .yy-tab-layout--aside {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 52fr) minmax(0, 48fr);
  }
  .yy-page--skills > .yy-tab-layout--aside { grid-template-rows: minmax(0, 52fr) minmax(0, 48fr); }
  .yy-page--skills-detail { max-width: 1680px; }
  .yy-detail-aside { height: auto; max-height: none; }
  .yy-detail-aside__panel { width: 100%; }
}
@container (max-width: 640px) {
  .yy-appbar { padding-top: 10px; }
  .yy-card__head { padding: 13px 14px 9px; }
  .yy-card__body { padding: 0 14px 12px; }
  .yy-card__footer { padding: 10px 14px; }
  .yy-row, .yy-listrow { padding-left: 14px; padding-right: 14px; }
  .yy-toolbar { padding-left: 14px; padding-right: 14px; }
  .yy-scope > .yy-section-head { padding-left: 14px; padding-right: 14px; }
  .yy-drawer { width: 100%; border-left: 0; }
  .yy-drawer__head { padding: 16px 16px 12px; }
  .yy-drawer__body { padding: 14px 16px 24px; }
  .yy-drawer__foot { padding: 10px 16px; }
}
@container (max-width: 480px) {
  .yy-brand__sub { display: none; }
  .yy-context { order: 3; flex-basis: 100%; }
  .yy-actions { margin-left: auto; }
  .yy-page { gap: 12px; padding-top: 12px; }
  .yy-tab { padding: 0 10px; font-size: 12.5px; }
  .yy-balance__amount { font-size: 26px; line-height: 32px; }
  .yy-col-date { display: none; }
  .yy-col-money { width: 74px; }
  .yy-card__head { gap: 8px 10px; }
}

@media (prefers-reduced-motion: reduce) {
  .yy-root *,
  .yy-root *::before,
  .yy-root *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
}
`

    /* ============================== shared helpers ============================= */

    const cx = (...parts) => parts.filter(Boolean).join(' ')

    function Styles() {
      return h('style', null, CSS)
    }

    const ICON_PATHS = {
      book: ['M5 5.5h9.5l4.5 2.8v11.2H5z', 'M9 10h6.5'],
      spark: ['M12 4l1.6 4.9 4.9 1.6-4.9 1.6L12 17l-1.6-4.9L5.5 10.5l4.9-1.6z', 'M18.4 15.6l.6 1.8 1.8.6-1.8.6-.6 1.8-.6-1.8-1.8-.6 1.8-.6z'],
      stack: ['M4.5 7.5l7.5-3.5 7.5 3.5-7.5 3.5z', 'M4.5 15.2l7.5-3.5 7.5 3.5-7.5 3.5z'],
      plug: ['M9 4h6v3h3v5h-3v8H9v-8H6V7h3z', 'M12 12v3'],
      user: ['M12 5.5a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 1 1 0-6.4z', 'M6 18.5c.8-3 3-4.5 6-4.5s5.2 1.5 6 4.5'],
      sliders: ['M5 7.5h14', 'M5 12h14', 'M5 16.5h14', 'M9 5.5v4', 'M15 10v4', 'M11 14.5v4'],
      globe: ['M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 1 0 0-15z', 'M4.5 12h15', 'M12 4.5c2.6 2.4 2.6 12.6 0 15', 'M12 4.5c-2.6 2.4-2.6 12.6 0 15'],
      refresh: ['M20 12a8 8 0 1 1-3.5 6.6', 'M4 12a8 8 0 0 1 3.5-6.6', 'M20 5v5h-5', 'M4 19v-5h5'],
      search: ['M11 4.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 1 1 0-11z', 'M16 16l4 4'],
      close: ['M6 6l12 12', 'M18 6l-12 12'],
      check: ['M5 12.5l4.5 4.5L19 7.5'],
      alert: ['M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 1 0 0-15z', 'M12 8.5v4.5', 'M12 16v.2'],
      back: ['M14.5 6l-6 6 6 6'],
      download: ['M12 5v8.5', 'M8 10l4 4 4-4', 'M5 19h14'],
      package: ['M4.5 7.5l7.5-3.5 7.5 3.5-7.5 3.5z', 'M4.5 12.5h15v5H4.5z'],
      gear: ['M12 8.8a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 1 1 0-6.4z', 'M12 3.8v2.4', 'M12 17.8v2.4', 'M3.8 12h2.4', 'M17.8 12h2.4'],
      folder: ['M4.5 7h6l2 2h7v11H4.5z', 'M4.5 11h15'],
      layers: ['M4.5 8.2l7.5-3.5 7.5 3.5-7.5 3.5z', 'M4.5 13.4l7.5-3.5 7.5 3.5-7.5 3.5z'],
    }

    function Icon({ name, size = 15 }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.package
      return h('svg', {
        className: 'yy-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    // Symmetric geometric Y: mirrored arms and a centred stem, drawn with round
    // strokes so it reads the same in every font environment. Keep it in sync
    // with the icon.svg artwork.
    const MARK_PATH = 'M15 15 L32 37 L49 15 M32 37 L32 51'
    const MARK_VIEWBOX = '11 11 42 43'

    function Mark({ size = 18 }) {
      return h('svg', {
        width: size, height: size, viewBox: MARK_VIEWBOX,
        // The host theme can size bare <svg> icons from its own CSS; repeat the
        // intended box inline so the mark is always drawn at `size`.
        style: { width: size + 'px', height: size + 'px' },
        fill: 'none', stroke: 'currentColor', strokeWidth: 8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: MARK_PATH }))
    }

    /** Hard ceiling for one gateway round trip; abort so the panel never waits forever. */
    const API_TIMEOUT_MS = 15000

    async function api(path, init) {
      await discoverGateway()
      let response
      // Ask for JSON only when a body is sent: a GET carrying JSON headers needs
      // a CORS preflight for nothing, and a preflight the gateway rejects arrives
      // here as an opaque "Failed to fetch".
      const jsonHeaders = init && init.body !== undefined ? { 'Content-Type': 'application/json' } : {}
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
      try {
        response = await fetch(BASE + path, { ...init, headers: { ...jsonHeaders, ...(init && init.headers) }, signal: controller.signal })
      } catch (error) {
        if (error && error.name === 'AbortError') {
          console.warn('[yonyou] gateway request timed out:', BASE + path)
          throw new Error('请求超时，请稍后重试。')
        }
        console.warn('[yonyou] gateway request failed:', BASE + path, error)
        throw new Error('本地网关 ' + BASE.replace(/^https?:\/\//, '') + ' 不可达（' + error.message + '），请稍后重试。')
      } finally {
        clearTimeout(timer)
      }
      const text = await response.text()
      let data
      try { data = text ? JSON.parse(text) : {} } catch { data = { error: text } }
      if (!response.ok) {
        const raw = (data && data.error) || 'HTTP ' + response.status
        console.warn('[yonyou] gateway error:', BASE + path, raw)
        throw new Error(friendlyErrorText(raw))
      }
      return data
    }

    /** Gateway errors are API-facing English; the panel only shows Chinese. */
    function friendlyErrorText(message) {
      const text = String(message == null ? '' : message).trim()
      if (/[\u4e00-\u9fa5]/.test(text)) return text
      if (/not signed in|session expired|YONYOU_NOT_SIGNED_IN|unauthori[sz]ed/i.test(text)) {
        return '登录状态已过期，请在「账号」页签重新登录后重试。'
      }
      if (/fetch failed|ECONNREFUSED|socket hang up|ENOTFOUND|EAI_AGAIN/i.test(text)) {
        return '本地网关不可达，请重启 DeepSeek Harness 后重试。'
      }
      if (/request timeout|timed out|timeout/i.test(text)) return '请求超时，请稍后重试。'
      const http = /HTTP\s*(\d{3})/i.exec(text)
      if (http) {
        return /^4/.test(http[1])
          ? '请求未通过（HTTP ' + http[1] + '），请检查登录状态后重试。'
          : '用友服务暂时不可用（HTTP ' + http[1] + '），请稍后重试。'
      }
      if (/too many requests|rate limit/i.test(text)) return '请求过于频繁，请稍后重试。'
      return '请求失败，请稍后重试。'
    }

    /**
     * Market packages use emoji as their icon. A few older packages carry a
     * named icon instead (e.g. "claude" on 「更新旗舰版特征值」), which would
     * otherwise leak into the row title as literal text.
     */
    function displayIcon(icon) {
      const value = typeof icon === 'string' ? icon.trim() : ''
      if (!value) return '📦'
      return /\p{Extended_Pictographic}/u.test(value) ? value : '📦'
    }

    function fmtCount(value) {
      const n = Number(value) || 0
      return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n)
    }

    function fmtBytes(value) {
      const n = Number(value) || 0
      if (n <= 0) return '—'
      if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
      if (n >= 1024) return Math.round(n / 1024) + ' KB'
      return n + ' B'
    }

    function fmtMoney(value) {
      const n = Number(value)
      return Number.isFinite(n) ? '¥' + n.toFixed(2) : '—'
    }

    function fmtTokens(value) {
      const n = Number(value) || 0
      if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿'
      if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万'
      return String(n)
    }

    function fmtTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
    }

    /** Workspace list may be empty right after boot while the Host registry mounts. */
    async function apiWorkspaces(attempts = 8, delay = 600) {
      let last = { workspaces: [] }
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        last = await api('/api/workspaces')
        if ((last.workspaces || []).length > 0) return last
        if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delay))
      }
      return last
    }

    /* ============================ presentation atoms =========================== */

    function Btn({ variant = 'default', size, icon, children, onClick, disabled, busy, title, ariaLabel, type = 'button' }) {
      const iconOnly = Boolean(icon) && children === undefined
      return h('button', {
        type,
        className: cx(
          'yy-btn',
          variant && variant !== 'default' ? 'yy-btn--' + variant : null,
          size ? 'yy-btn--' + size : null,
          iconOnly ? 'yy-btn--icon' : null,
        ),
        onClick,
        disabled: Boolean(disabled || busy),
        title,
        'aria-label': ariaLabel || title,
        'aria-busy': busy ? 'true' : undefined,
      },
        busy ? h('span', { className: 'yy-spin' }) : icon ? h(Icon, { name: icon, size: size === 'sm' ? 12 : 14 }) : null,
        children === undefined ? null : h('span', null, children),
      )
    }

    function Chip({ tone = 'neutral', dot = false, children, title, onClick }) {
      const chipClass = cx('yy-chip', tone && tone !== 'neutral' ? 'yy-chip--' + tone : null, onClick ? 'yy-chip--action' : null)
      if (onClick) {
        return h('button', { type: 'button', className: chipClass, title, onClick }, dot ? h('span', { className: 'yy-chip__dot' }) : null, children)
      }
      return h('span', { className: chipClass, title }, dot ? h('span', { className: 'yy-chip__dot' }) : null, children)
    }

    function isScrollBox(node) {
      if (!node || !node.scrollHeight) return false
      const style = window.getComputedStyle(node)
      return (style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1
    }

    function findHostScroller(node) {
      let current = node ? node.parentElement : null
      while (current) {
        if (isScrollBox(current)) return current
        current = current.parentElement
      }
      const host = node ? node.closest('[data-conversation-scroll]') : null
      return host instanceof HTMLElement ? host : null
    }

    function useWheelFallback(ref) {
      React.useEffect(function () {
        const el = ref.current
        if (!el) return undefined
        const root = el.closest('.yy-root') || el
        const scrollable = function (node) {
          return Boolean(node) && node.scrollHeight > node.clientHeight + 1 && (function () {
            const style = window.getComputedStyle(node)
            return style.overflowY === 'auto' || style.overflowY === 'scroll'
          })()
        }
        const scrollBy = function (target, event) {
          const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? target.clientHeight * 0.9 : 1
          const max = Math.max(0, target.scrollHeight - target.clientHeight)
          const next = Math.max(0, Math.min(target.scrollTop + event.deltaY * unit, max))
          if (Math.abs(next - target.scrollTop) < 1) return false
          target.scrollTop = next
          return true
        }
        const findLocalScroller = function (event) {
          let node = event.target instanceof Element ? event.target : null
          while (node && node !== root) {
            if (scrollable(node)) return node
            node = node.parentElement
          }
          return null
        }
        const onWheel = function (event) {
          if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.deltaY === 0) return
          const local = findLocalScroller(event)
          if (local && scrollBy(local, event)) {
            event.preventDefault()
            return
          }
          const host = findHostScroller(el)
          if (host && scrollBy(host, event)) event.preventDefault()
        }
        root.addEventListener('wheel', onWheel, { passive: false })
        return function () {
          root.removeEventListener('wheel', onWheel)
        }
      }, [])
    }
    // The shell drops the toast into the scroll column above this breakpoint and
    // pins it to the header below it; track the width in state so crossing the
    // breakpoint re-renders instead of freezing the layout at mount time.
    const COMPACT_BREAKPOINT = 1200

    function useCompact() {
      const [compact, setCompact] = React.useState(() => typeof window !== 'undefined' && window.innerWidth < COMPACT_BREAKPOINT)
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const update = () => setCompact(window.innerWidth < COMPACT_BREAKPOINT)
        update()
        window.addEventListener('resize', update)
        return () => window.removeEventListener('resize', update)
      }, [])
      return compact
    }

    // Settings page and conversation view both drive the same per-workspace
    // state; these helpers keep the semantics (and the copy) in one place.
    const POLISH_MODEL_KEY = 'dsh-yonyou.polishModel'

    function toggleSelected(previous, id) {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    }

    function makeBasesLabel(options, binding) {
      const nameById = new Map(options.map((option) => [String(option.id), option.name]))
      const revisions = (binding && binding.revisions) || {}
      return (bases) => (bases && bases.length
        ? bases.map((id) => {
            const name = nameById.get(String(id)) || '#' + id
            return revisions[String(id)] ? name + ' v' + revisions[String(id)] : name
          }).join('、')
        : '（空）')
    }

    function readZipFile(event, onFile, onNotice) {
      const file = event.target.files && event.target.files[0]
      if (!file) { onFile(null); return }
      const reader = new FileReader()
      reader.onload = () => {
        const result = String(reader.result || '')
        onFile({ name: file.name, dataBase64: result.slice(result.indexOf(',') + 1) })
        onNotice('已选择：' + file.name)
      }
      reader.onerror = () => onNotice('读取文件失败')
      reader.readAsDataURL(file)
    }

    function readPolishModel() {
      try { return localStorage.getItem(POLISH_MODEL_KEY) || '' } catch { return '' }
    }

    function writePolishModel(value) {
      try { localStorage.setItem(POLISH_MODEL_KEY, value) } catch {}
    }

    function Card({ title, desc, icon, count, right, children, footer, className, bodyClassName, footnote }) {
      const hasHead = Boolean(title || desc || icon || right)
      return h('section', { className: cx('yy-card', className) },
        hasHead
          ? h('header', { className: 'yy-card__head' },
              icon ? h('span', { className: 'yy-card__icon' }, h(Icon, { name: icon, size: 16 })) : null,
              h('div', { className: 'yy-card__heading' },
                title ? h('h2', { className: 'yy-card__title' }, title, count !== undefined && count !== null ? h(Chip, { tone: 'strong' }, count) : null) : null,
                desc ? h('p', { className: 'yy-card__desc' }, desc) : null,
              ),
              right ? h('div', { className: 'yy-card__actions' }, right) : null,
            )
          : null,
        h('div', { className: cx('yy-card__body', bodyClassName) }, children),
        footnote ? h('p', { className: 'yy-card__footnote', style: { padding: '0 16px 12px' } }, footnote) : null,
        footer ? h('footer', { className: 'yy-card__footer' }, footer) : null,
      )
    }

    function Row({ label, children, last, onClick, className }) {
      return h('div', {
        className: cx('yy-row', onClick ? 'yy-row--link' : null, className),
        onClick,
      },
        label ? h('span', { className: 'yy-row__label' }, label) : null,
        children,
      )
    }

    function Field({ label, hint, error, children, className }) {
      return h('label', { className: cx('yy-field', className) },
        label ? h('span', { className: 'yy-field__label' }, label) : null,
        children,
        error ? h('span', { className: 'yy-field__error' }, error) : null,
        hint ? h('span', { className: 'yy-field__hint' }, hint) : null,
      )
    }

    function Stat({ label, value }) {
      return h('div', { className: 'yy-stat' },
        h('span', { className: 'yy-stat__label' }, label),
        h('span', { className: 'yy-stat__value', title: typeof value === 'string' ? value : undefined }, value),
      )
    }

    function Switch({ on, onClick, title, disabled }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': title || undefined,
        title,
        disabled: Boolean(disabled),
        onClick,
        className: cx('yy-switch', on ? 'is-on' : null),
      },
        h('span', { className: 'yy-switch__track' }),
        h('span', null, on ? '已启用' : '已禁用'),
      )
    }

    function Tabs({ items, value, onChange, ariaLabel, idPrefix = 'yy' }) {
      const ref = React.useRef(null)
      const glideRef = React.useRef(null)
      const placedRef = React.useRef(false)
      const layoutEffect = React.useLayoutEffect || React.useEffect
      layoutEffect(() => {
        const list = ref.current
        if (!list) return
        let frame = 0
        const apply = () => {
          frame = 0
          const node = list.querySelector('[role="tab"][aria-selected="true"]')
          const glide = glideRef.current
          if (!node || !glide) return
          glide.style.width = node.offsetWidth + 'px'
          glide.style.height = node.offsetHeight + 'px'
          glide.style.transform = 'translate(' + node.offsetLeft + 'px,' + node.offsetTop + 'px)'
          if (!placedRef.current) {
            placedRef.current = true
            glide.style.transition = 'none'
            requestAnimationFrame(() => { glide.style.transition = '' })
            glide.style.opacity = '1'
          }
        }
        apply()
        const schedule = () => {
          if (frame) return
          frame = requestAnimationFrame(apply)
        }
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
        if (observer) observer.observe(list)
        window.addEventListener('resize', schedule)
        return () => {
          if (frame) cancelAnimationFrame(frame)
          if (observer) observer.disconnect()
          window.removeEventListener('resize', schedule)
        }
      }, [value, items.length])
      const onKeyDown = (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
        if (!ref.current) return
        const nodes = Array.from(ref.current.querySelectorAll('[role="tab"]'))
        if (nodes.length === 0) return
        const index = nodes.findIndex((node) => node.getAttribute('aria-selected') === 'true')
        let next = index
        if (event.key === 'ArrowLeft') next = Math.max(0, index - 1)
        else if (event.key === 'ArrowRight') next = Math.min(nodes.length - 1, index + 1)
        else if (event.key === 'Home') next = 0
        else next = nodes.length - 1
        event.preventDefault()
        if (next !== index && nodes[next]) {
          nodes[next].focus()
          onChange(items[next].key)
        }
      }
      return h('div', {
        ref,
        className: 'yy-tabs',
        role: 'tablist',
        'aria-label': ariaLabel,
        onKeyDown,
      }, h('span', { ref: glideRef, className: 'yy-tab__glide', 'aria-hidden': 'true' }), items.map((item) => h('button', {
        key: item.key,
        type: 'button',
        role: 'tab',
        id: idPrefix + '-tab-' + item.key,
        'aria-selected': value === item.key ? 'true' : 'false',
        'aria-controls': idPrefix + '-panel-' + item.key,
        tabIndex: value === item.key ? 0 : -1,
        className: 'yy-tab',
        onClick: () => onChange(item.key),
      },
        item.icon ? h('span', { className: 'yy-tab__icon' }, h(Icon, { name: item.icon, size: 13 })) : null,
        item.label,
      )))
    }

    function Segmented({ items, value, onChange, label, className }) {
      return h('div', { className: cx('yy-seg', className), role: 'group', 'aria-label': label }, items.map((item) => h('button', {
        key: item.key,
        type: 'button',
        'aria-pressed': value === item.key ? 'true' : 'false',
        className: 'yy-seg__item',
        onClick: () => onChange(item.key),
      }, item.label)))
    }

    function Spinner() {
      return h('span', { className: 'yy-spin' })
    }

    function Skeleton({ rows = 3 }) {
      return h('div', { className: 'yy-skel', 'aria-hidden': true },
        h('div', { className: 'yy-skel__line yy-skel__line--title' }),
        Array.from({ length: rows }, (_, index) => h('div', {
          key: index,
          className: cx('yy-skel__line', index % 2 === 0 ? 'yy-skel__line--long' : 'yy-skel__line--mid'),
        })),
      )
    }

    function EmptyState({ icon = 'package', title, desc, action }) {
      return h('div', { className: 'yy-empty' },
        h('span', { className: 'yy-empty__icon' }, h(Icon, { name: icon, size: 18 })),
        title ? h('div', { className: 'yy-empty__title' }, title) : null,
        desc ? h('div', { className: 'yy-empty__desc' }, desc) : null,
        action || null,
      )
    }

    function ErrorBanner({ message, onRetry, onDismiss }) {
      if (!message) return null
      return h('div', { className: 'yy-banner yy-banner--error', role: 'alert' },
        h('span', { className: 'yy-banner__icon' }, h(Icon, { name: 'alert', size: 16 })),
        h('div', { className: 'yy-banner__body' }, h('div', { className: 'yy-banner__text' }, message)),
        onRetry || onDismiss
          ? h('div', { className: 'yy-banner__actions' },
              onRetry ? h(Btn, { size: 'sm', variant: 'quiet', onClick: onRetry }, '重试') : null,
              onDismiss ? h(Btn, { size: 'sm', variant: 'quiet', icon: 'close', onClick: onDismiss, ariaLabel: '关闭' }) : null,
            )
          : null,
      )
    }

    function NoticeBanner({ message, onDismiss }) {
      if (!message) return null
      return h('div', { className: 'yy-banner yy-banner--notice', role: 'status' },
        h('span', { className: 'yy-banner__icon' }, h(Icon, { name: 'check', size: 16 })),
        h('div', { className: 'yy-banner__body' }, h('div', { className: 'yy-banner__text' }, message)),
        onDismiss
          ? h('div', { className: 'yy-banner__actions' }, h(Btn, { size: 'sm', variant: 'quiet', icon: 'close', onClick: onDismiss, ariaLabel: '关闭' }))
          : null,
      )
    }

    /**
     * Read-only detail for one market package, rendered as a second column of
     * the skills tab itself: the list keeps its width and the pane follows the
     * page instead of opening a window-level modal.
     */
    function SkillDetailDrawer({ detail, onClose }) {
      if (!detail) return null
      const official = detail.official || null
      const item = detail.item || null
      const bundle = detail.bundle || null
      const skills = bundle && Array.isArray(bundle.skills) ? bundle.skills : []
      const folders = (official && Array.isArray(official.folders) && official.folders.length > 0)
        ? official.folders
        : ((bundle && Array.isArray(bundle.folders) && bundle.folders.length > 0)
          ? bundle.folders
          : ((item && Array.isArray(item.folders)) ? item.folders : []))
      const name = (official && official.name) || (bundle && bundle.title) || (item && item.name) || '技能包'
      const description = (official && official.description) || (bundle && bundle.description) || (item && item.description) || '暂无介绍'
      const icon = displayIcon((official && official.icon) || (bundle && bundle.icon) || (item && item.icon))
      const version = (official && official.version) || (bundle && bundle.version) || (item && item.version) || ''
      const skillCount = skills.length > 0 ? skills.length : (folders.length || (item && item.skillCount) || 0)
      const installedNames = new Set(bundle && Array.isArray(bundle.installedNames) ? bundle.installedNames : [])
      const deployedCount = bundle ? (bundle.installedCount || 0) : (item ? (item.deployedCount || 0) : installedNames.size)
      const fullyDeployed = bundle ? Boolean(bundle.fullyInstalled) : Boolean(item && item.deployed)
      const partiallyDeployed = !fullyDeployed && deployedCount > 0
      const cached = bundle ? !bundle.local : Boolean(item && item.cached)
      const isLocal = Boolean((bundle && bundle.local) || (item && item.local))
      const cacheVersion = (item && item.cachedVersion) || (bundle && !bundle.local ? version : '')
      const updateAvailable = Boolean(item && item.updateAvailable)
      const tags = (official && Array.isArray(official.tags) && official.tags.length > 0)
        ? official.tags
        : ((item && Array.isArray(item.tags)) ? item.tags : [])
      const category = (official && official.categoryGroup) || (item && item.categoryGroup) || ''
      const rating = Number((official && official.rating) || (item && item.rating) || 0)
      const ratingCount = Number((official && official.ratingCount) || (item && item.ratingCount) || 0)
      const downloads = Number((official && official.downloads) || (item && item.downloads) || 0)
      const invocations = Number((official && official.invocations) || (item && item.invocations) || 0)
      const zipSize = Number((official && official.zipFileSize) || (item && item.zipFileSize) || 0)
      const installedAt = (official && official.installedAt) || (item && item.installedAt) || ''
      const uploader = (official && official.uploader) || ''
      const organization = (official && official.organization) || ''
      const updatedAt = (official && official.updatedAt) || ''
      const docUrl = (official && official.docUrl) || ''
      const changelog = (official && official.changelog) || ''
      const promptTemplate = (official && official.promptTemplate) || ''

      const officialRows = []
      if (uploader) officialRows.push(['发布者', uploader])
      if (organization) officialRows.push(['所属组织', organization])
      if (category) officialRows.push(['分类', category])
      if (updatedAt) officialRows.push(['最近更新', fmtTime(updatedAt)])
      if (/^https?:\/\//i.test(docUrl)) officialRows.push(['官方文档', h('a', { className: 'yy-drawer__link', href: docUrl, target: '_blank', rel: 'noreferrer' }, '在浏览器中打开')])
      if (changelog) officialRows.push(['更新说明', changelog])

      const metrics = []
      if (rating > 0) metrics.push(['市场评分', rating.toFixed(1) + (ratingCount > 0 ? '（' + fmtCount(ratingCount) + ' 人）' : '')])
      if (downloads > 0) metrics.push(['下载量', fmtCount(downloads)])
      if (invocations > 0) metrics.push(['调用量', fmtCount(invocations)])
      if (zipSize > 0) metrics.push(['包大小', fmtBytes(zipSize)])
      metrics.push(['包含技能', String(skillCount) + ' 个'])
      metrics.push(['缓存状态', isLocal ? '本工作区已有' : (cached ? (cacheVersion ? '已缓存 v' + cacheVersion : '已缓存') : '未缓存')])
      metrics.push(['部署状态', fullyDeployed
        ? '已整包部署'
        : (partiallyDeployed ? '部分部署 ' + deployedCount + '/' + skillCount : '未部署')])
      if (installedAt) metrics.push(['最近部署', fmtTime(installedAt)])

      const contents = skills.length > 0
        ? h('div', { className: 'yy-drawer__skills' }, skills.map((skill) => h('div', { key: skill.name, className: 'yy-drawer__skill' },
            h('div', { className: 'yy-drawer__skill-head' },
              h('span', { className: 'yy-drawer__skill-name' }, skill.name),
              version && skill.version && skill.version !== version ? h(Chip, { tone: 'idle' }, 'v' + skill.version) : null,
              installedNames.has(skill.name) ? h(Chip, { tone: 'ok' }, '已部署') : null,
            ),
            skill.description ? h('span', { className: 'yy-drawer__skill-desc' }, skill.description) : null,
          )))
        : folders.length > 0
          ? h('div', { className: 'yy-drawer__skills' }, folders.map((folder) => h('div', { key: folder, className: 'yy-drawer__skill' },
              h('div', { className: 'yy-drawer__skill-head' }, h('span', { className: 'yy-drawer__skill-name' }, folder)),
              h('span', { className: 'yy-drawer__skill-desc' }, '下载后可查看这个技能的说明。'),
            )))
          : h('div', { className: 'yy-drawer__empty' }, '这个技能包没有可展示的技能清单。')

      return h('aside', {
        className: 'yy-drawer',
        'aria-label': name + ' 详情',
      },
        h('header', { className: 'yy-drawer__head' },
          h('span', { className: 'yy-drawer__icon' }, icon),
          h('div', { className: 'yy-drawer__heading' },
            h('h2', { className: 'yy-drawer__title' }, name),
            h('div', { className: 'yy-drawer__chips' },
              version ? h(Chip, { tone: 'idle' }, 'v' + version) : null,
              h(Chip, { tone: 'idle' }, String(skillCount) + ' 个技能'),
              isLocal ? h(Chip, { tone: 'idle' }, '本工作区已有') : null,
              !isLocal && cached ? h(Chip, { tone: 'strong' }, '已缓存') : null,
              updateAvailable ? h(Chip, { tone: 'warn' }, '可更新') : null,
              fullyDeployed
                ? h(Chip, { tone: 'accent' }, '已部署')
                : (partiallyDeployed ? h(Chip, { tone: 'warn' }, '部分部署') : null),
            ),
          ),
          h('button', { type: 'button', className: 'yy-drawer__close', onClick: onClose, 'aria-label': '关闭详情' },
            h(Icon, { name: 'close', size: 16 })),
        ),
        h('div', { className: 'yy-drawer__body' },
          h('p', { className: 'yy-drawer__desc' }, description),
          tags.length > 0
            ? h('div', { className: 'yy-inline' },
                h('span', { className: 'yy-hint' }, '标签'),
                tags.map((tag) => h(Chip, { key: 'tag:' + tag, tone: 'idle' }, tag)))
            : null,
          h('div', { className: 'yy-drawer__metrics' }, metrics.map(([label, value]) => h('div', { key: label, className: 'yy-metric' },
            h('span', { className: 'yy-metric__label' }, label),
            h('span', { className: 'yy-metric__value' }, value),
          ))),
          officialRows.length > 0
            ? h('section', { className: 'yy-drawer__section' },
                h('h3', { className: 'yy-drawer__section-title' }, '官方信息'),
                h('div', { className: 'yy-drawer__facts' }, officialRows.map(([label, value]) => h('div', { key: label, className: 'yy-drawer__fact' },
                  h('span', { className: 'yy-drawer__fact-label' }, label),
                  h('span', { className: 'yy-drawer__fact-value' }, value),
                ))))
            : null,
          promptTemplate
            ? h('section', { className: 'yy-drawer__section' },
                h('h3', { className: 'yy-drawer__section-title' }, '使用示例'),
                h('div', { className: 'yy-drawer__prompt' }, promptTemplate))
            : null,
          h('section', { className: 'yy-drawer__section' },
            h('h3', { className: 'yy-drawer__section-title' },
              '包含的技能',
              h(Chip, { tone: 'strong' }, String(skillCount)),
            ),
            h('p', { className: 'yy-hint' }, '仅供查看。部署或移除请在列表中按整个技能包勾选，保存后统一生效。'),
            contents,
          ),
        ),
        h('footer', { className: 'yy-drawer__foot' },
          h('span', { className: 'yy-hint' }, '技能包详情只读展示'),
          h('span', { className: 'yy-spacer' }),
          h(Btn, { size: 'sm', onClick: onClose }, '关闭'),
        ),
      )
    }

    /**
     * Read-only detail drawer living in the tab layout: it is a sibling of the
     * skills-list card (never a child), pinned to the right edge of the tab page.
     * Below 1200px the tab layout stacks and it becomes a bounded region below
     * the list, so nothing ever overlays the list.
     */
    function SkillDetailAside({ detail, onClose }) {
      if (!detail) return null
      return h('aside', {
        className: 'yy-detail-aside',
        onMouseDown: (event) => {
          // Only a click on the empty backdrop (narrow layout) closes the drawer.
          if (event.target === event.currentTarget) onClose()
        },
      },
        h('div', { className: 'yy-detail-aside__panel' },
          h(SkillDetailDrawer, { detail, onClose }),
        ),
      )
    }

    const PURPOSE_LABELS = { DEVELOPMENT: '研发', IMPLEMENTATION: '实施', PROJECT_MANAGEMENT: '项目管理', LEGACY_UNKNOWN: '历史未分类' }
    const STATUS_LABELS = { PENDING: '待审批', APPROVED: '已批准', REJECTED: '已驳回', CANCELLED: '已撤回', AUTO_CLOSED: '已关闭' }
    const ACCOUNT_KINDS = { INTERNAL_ORG: '内部机构', GROUP_COMPANY: '集团公司', EXTERNAL_PARTNER: '外部伙伴', NON_SETTLEMENT: '非结算账户' }
    const SETTLEMENT_MODES = { PREPAID: '预付费', POSTPAID: '后付费' }
    const BUDGET_POLICIES = { MANUAL: '人工审批', AUTO: '自动发放' }
    const CYCLE_LABELS = { MONTHLY: '按月', QUARTERLY: '按季', YEARLY: '按年' }
    const STATUS_TONES = { PENDING: 'warn', APPROVED: 'ok', REJECTED: 'bad', CANCELLED: 'idle', AUTO_CLOSED: 'idle' }

    /* ============================== billing panel ============================== */

    function BillingPanel() {
      const [data, setData] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [form, setForm] = React.useState({ amount: '', purposeCategory: 'DEVELOPMENT', reason: '', code: '' })
      const [codeLeft, setCodeLeft] = React.useState(0)
      const [unblockReason, setUnblockReason] = React.useState('')
      const clock = React.useRef(null)

      const load = async () => {
        setBusy('load'); setError('')
        try { setData(await api('/api/billing')) } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      React.useEffect(() => {
        load()
        return () => { if (clock.current) clearInterval(clock.current) }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      const startTimer = (seconds) => {
        setCodeLeft(seconds)
        if (clock.current) clearInterval(clock.current)
        clock.current = setInterval(() => {
          setCodeLeft((previous) => {
            if (previous <= 1) { clearInterval(clock.current); clock.current = null; return 0 }
            return previous - 1
          })
        }, 1000)
      }

      const balance = data && data.balance ? data.balance : null
      const account = balance && balance.account ? balance.account : null
      const usageRows = data && data.usage && Array.isArray(data.usage.content) ? data.usage.content : []
      const totals = data && data.usage ? data.usage.totals : null
      const requests = data && data.requests && Array.isArray(data.requests.content) ? data.requests.content : []
      const relay = data && data.relayBlock ? data.relayBlock : null
      const profile = data && data.profile ? data.profile : {}
      const needCode = Boolean(profile.email) && profile.rechargeVerificationRequired !== false
      const maxAmount = balance && Number.isFinite(Number(balance.remainingAllowance)) ? Number(balance.remainingAllowance) : null
      const reasonText = String(form.reason || '')
      const reasonMeaningful = Array.from(reasonText).filter((char) => !/[\s\p{Z}]/u.test(char)).length
      const pending = requests.find((item) => item.status === 'PENDING') || null

      const sendCode = async () => {
        if (codeLeft > 0) return
        setBusy('code'); setError('')
        try {
          const result = await api('/api/billing/send-code', { method: 'POST' })
          setNotice((result && result.message) || '验证码已发送，请查收邮箱')
          startTimer(Number(result && result.resendCooldownSeconds) || 60)
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const submit = async () => {
        if (!form.purposeCategory) { setError('请选择申请用途分类'); return }
        if (reasonMeaningful <= 10 || Array.from(reasonText).length > 500) { setError('申请原因需至少 11 个有效字符，且不超过 500 字符'); return }
        const amount = String(form.amount || '').trim() === '' ? null : Number(form.amount)
        if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) { setError('申请金额格式不正确'); return }
        if (amount !== null && maxAmount !== null && amount > maxAmount) { setError('申请金额不能超过剩余额度 ' + fmtMoney(maxAmount)); return }
        if (needCode && !/^\d{6}$/.test(String(form.code || '').trim())) { setError('请输入 6 位邮箱验证码'); return }
        setBusy('apply'); setError(''); setNotice('')
        try {
          await api('/api/billing/apply', {
            method: 'POST',
            body: JSON.stringify({ amount, purposeCategory: form.purposeCategory, reason: form.reason, code: needCode ? String(form.code).trim() : null }),
          })
          setForm({ amount: '', purposeCategory: 'DEVELOPMENT', reason: '', code: '' })
          setNotice('申请已提交，等待管理员审批')
          await load()
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const cancelRequest = async (id) => {
        if (!window.confirm('撤回这条预算申请？')) return
        setBusy('cancel'); setError(''); setNotice('')
        try { await api('/api/billing/cancel', { method: 'POST', body: JSON.stringify({ id }) }); setNotice('申请已撤回'); await load() } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const submitUnblock = async () => {
        setBusy('unblock'); setError(''); setNotice('')
        try {
          const result = await api('/api/billing/unblock', { method: 'POST', body: JSON.stringify({ reason: unblockReason }) })
          setNotice((result && result.message) || '解封申请已提交')
          setUnblockReason('')
          await load()
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const stat = (label, value) => h(Stat, { label, value })

      const accountLine = account
        ? [account.accountName, ACCOUNT_KINDS[account.accountKind] || account.accountKind, SETTLEMENT_MODES[account.settlementMode] || account.settlementMode, CYCLE_LABELS[account.settlementCycle] || account.settlementCycle, '预算策略：' + (BUDGET_POLICIES[account.budgetPolicy] || account.budgetPolicy), account.userBudgetCap ? '单人上限 ' + fmtMoney(account.userBudgetCap) : ''].filter(Boolean).join(' · ')
        : ''

      const loading = busy === 'load' && !data

      const balanceCard = h(Card, {
        title: '余额',
        icon: 'stack',
        desc: loading ? '正在读取计费信息…' : accountLine || undefined,
        right: h(Btn, { size: 'sm', variant: 'quiet', icon: 'refresh', busy: busy === 'load', onClick: load }, busy === 'load' ? '刷新中…' : '刷新'),
      },
        loading
          ? h(Skeleton, { rows: 3 })
          : h('div', { className: 'yy-stack' },
              h('div', { className: 'yy-balance' },
                h('span', { className: 'yy-balance__amount' }, balance ? fmtMoney(balance.balance) : '—'),
                h('span', { className: 'yy-balance__caption' }, '当前可用余额'),
              ),
              h('div', { className: 'yy-stats' },
                stat('今日消费', balance ? fmtMoney(balance.todaySpend) : '—'),
                stat('累计消耗', balance ? fmtMoney(balance.totalConsumed) : '—'),
                stat('累计充值', balance ? fmtMoney(balance.totalRecharged) : '—'),
                stat('剩余额度', balance ? (balance.remainingAllowance === null || balance.remainingAllowance === undefined ? '按授权使用' : fmtMoney(balance.remainingAllowance)) : '—'),
              ),
              !balance
                ? h('p', { className: 'yy-hint' }, '暂无余额信息（账号可能未开通计费账户，或需要管理员权限）。')
                : null,
            ),
      )

      const usageCard = h(Card, {
        title: '近 30 天用量',
        icon: 'book',
        desc: totals ? '合计 ' + fmtMoney(totals.amount_total) + ' · ' + fmtTokens(totals.quantity) + ' tokens · ' + fmtTokens(totals.event_count) + ' 次调用' : '按资源统计近 30 天的模型用量。',
      },
        loading
          ? h(Skeleton, { rows: 2 })
          : usageRows.length === 0
            ? h(EmptyState, { icon: 'book', title: '暂无用量记录。', desc: '近 30 天还没有产生模型调用用量。' })
            : h('div', { className: 'yy-list' }, usageRows.slice(0, 8).map((row, index) => h('div', {
                key: row.usage_date + '|' + row.resource_code + '|' + index,
                className: 'yy-listrow',
              },
                h('span', { className: 'yy-col-date' }, row.usage_date),
                h('span', { className: 'yy-listrow__main' },
                  h('span', { className: 'yy-listrow__title' }, row.resource_name || row.resource_code)),
                h('span', { className: 'yy-num yy-col-tokens' }, fmtTokens(row.quantity) + ' tokens'),
                h('span', { className: 'yy-num yy-col-money' }, fmtMoney(row.amount_total)),
              ))),
        usageRows.length > 8
          ? h('p', { className: 'yy-card__footnote', style: { padding: '8px 16px 0', margin: 0 } }, '仅展示最近 8 条记录')
          : null,
      )

      const applyCard = h(Card, {
        title: '申请预算',
        icon: 'spark',
        desc: '余额/预算不足时可申请；由管理员审批。金额可留空（按可申请上限），原因至少 11 个有效字符。' + (needCode ? ' 提交前需要邮箱验证码（' + profile.email + '）。' : ''),
        right: pending ? h(Chip, { tone: 'warn', dot: true }, '待审批') : null,
      },
        pending
          ? h('div', { className: 'yy-inline' },
              h('span', { className: 'yy-hint' }, '已有待审批申请：' + fmtMoney(pending.amount) + '（' + fmtTime(pending.createdAt) + '），请等待处理。'))
          : null,
        h('div', { className: 'yy-formgrid' },
          h(Field, { label: '金额（可选）' },
            h('input', {
              value: form.amount,
              onChange: (event) => setForm({ ...form, amount: event.target.value }),
              placeholder: maxAmount !== null ? '最多 ' + fmtMoney(maxAmount) : '留空表示按上限',
              className: 'yy-input',
              inputMode: 'decimal',
            })),
          h(Field, { label: '用途分类' },
            h('select', { value: form.purposeCategory, onChange: (event) => setForm({ ...form, purposeCategory: event.target.value }), className: 'yy-select' },
              ['DEVELOPMENT', 'IMPLEMENTATION', 'PROJECT_MANAGEMENT'].map((value) => h('option', { key: value, value }, PURPOSE_LABELS[value])))),
        ),
        h(Field, {
          label: '申请原因（必填）',
          hint: '有效字符 ' + reasonMeaningful + '/11 · 总长度 ' + Array.from(reasonText).length + '/500',
        },
          h('textarea', {
            value: form.reason,
            onChange: (event) => setForm({ ...form, reason: event.target.value }),
            rows: 3,
            placeholder: '说明用途、涉及的项目或客户、预计用量',
            className: 'yy-textarea',
          })),
        needCode
          ? h('div', { className: 'yy-inline' },
              h('input', {
                value: form.code,
                onChange: (event) => setForm({ ...form, code: event.target.value }),
                placeholder: '6 位邮箱验证码',
                className: 'yy-input',
                style: { width: 170, flex: 'none' },
                inputMode: 'numeric',
              }),
              h(Btn, { onClick: sendCode, disabled: busy === 'code' || codeLeft > 0, size: 'sm' },
                busy === 'code' ? '发送中…' : codeLeft > 0 ? codeLeft + ' 秒后重发' : '发送验证码'),
              h('span', { className: 'yy-hint' }, '验证码会发送到 ' + profile.email))
          : null,
        h('div', { className: 'yy-inline' },
          h(Btn, { onClick: submit, disabled: Boolean(pending), busy: busy === 'apply', variant: 'primary' }, busy === 'apply' ? '提交中…' : '提交申请'),
          h('span', { className: 'yy-hint' }, '提交后可在下方查看状态'),
        ),
        requests.length > 0
          ? h('div', { className: 'yy-stack' },
              h('div', { className: 'yy-section-head' }, '我的预算申请'),
              h('div', { className: 'yy-list' }, requests.map((item, index) => h('div', {
                  key: item.id,
                  className: 'yy-listrow yy-listrow--stacked',
                },
                  h(Chip, { tone: STATUS_TONES[item.status] || 'idle', dot: true }, STATUS_LABELS[item.status] || item.status),
                  h('span', { className: 'yy-listrow__main' },
                    h('span', { className: 'yy-listrow__title' },
                      item.amount === null ? '按上限' : fmtMoney(item.amount),
                      h('span', { className: 'yy-hint' }, PURPOSE_LABELS[item.purposeCategory] || item.purposeCategory)),
                    h('span', { className: 'yy-listrow__meta', title: item.reason || '' }, item.reason || ''),
                  ),
                  h('span', { className: 'yy-hint' }, fmtTime(item.createdAt)),
                  item.status === 'PENDING'
                    ? h(Btn, { size: 'sm', variant: 'quiet', onClick: () => cancelRequest(item.id), disabled: busy === 'cancel' }, '撤回')
                    : null,
                ))),
            )
          : null,
      )

      const relayCard = relay && relay.blocked
        ? h(Card, {
            title: '平台模型服务已暂停',
            icon: 'alert',
            desc: '当前账号的平台模型调用被限制，可提交解封申请（说明原因，最多 500 字），由管理员处理。',
            right: h(Chip, { tone: 'bad', dot: true }, '已阻断'),
          },
            (Array.isArray(relay.requests) ? relay.requests : []).slice(0, 3).map((item) => h('p', { key: item.id, className: 'yy-hint' },
              '#' + item.id + ' · ' + (STATUS_LABELS[item.status] || item.status) + ' · ' + (item.reason || '') + ' · ' + fmtTime(item.createdAt))),
            h(Field, { label: '解封说明', hint: Array.from(unblockReason).length + '/500' },
              h('textarea', {
                value: unblockReason,
                onChange: (event) => setUnblockReason(event.target.value),
                rows: 3,
                maxLength: 500,
                placeholder: '说明为何需要继续使用平台模型（不超过 500 字）',
                className: 'yy-textarea',
              })),
            h(Btn, { onClick: submitUnblock, disabled: busy === 'unblock', variant: 'primary' }, busy === 'unblock' ? '提交中…' : '申请解封'),
          )
        : null

      return h('div', { className: 'yy-stack yy-enter' },
        h(ErrorBanner, { message: error, onRetry: load, onDismiss: () => setError('') }),
        h(NoticeBanner, { message: notice, onDismiss: () => setNotice('') }),
        balanceCard,
        usageCard,
        applyCard,
        relayCard,
        data && Array.isArray(data.errors) && data.errors.length
          ? h('p', { className: 'yy-hint' }, '部分数据不可用：' + data.errors.join('；'))
          : null,
      )
    }

    /* ============================== skills editor ============================== */

    function SkillsEditor({ workspace, signedIn, onOpenAccount, embedded = false, detail = null, setDetail = () => {}, toast = '', setToast = () => {} }) {
      const [mode, setMode] = React.useState('market')

      // market browsing
      const [groups, setGroups] = React.useState([])
      const [group, setGroup] = React.useState('all')
      const [sub, setSub] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [applied, setApplied] = React.useState('')
      const [items, setItems] = React.useState([])
      const [page, setPage] = React.useState(0)
      const [pageSize, setPageSize] = React.useState(10)
      const [total, setTotal] = React.useState(0)
      const [hasMore, setHasMore] = React.useState(false)
      const [loading, setLoading] = React.useState(false)
      // Only the newest market request may land: a slow stale response must not
      // overwrite the items a later search or paging click already asked for.
      const marketSeq = React.useRef(0)
      // Detail state is owned by the page shell (Page / ConversationView), so the
      // popup can be mounted outside this editor's card, at the tab-page level.

      // downloaded cache + workspace installs
      const [cache, setCache] = React.useState(null)
      const [selected, setSelected] = React.useState(() => new Set())
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      // Transient save/download confirmations are rendered by the page shell in
      // the tab strip area, outside this skills card (see Page / ConversationView).

      const loadGroups = async () => {
        try {
          const data = await api('/api/skill-market/categories')
          setGroups(Array.isArray(data.groups) ? data.groups : [])
        } catch {
          /* optional chrome */
        }
      }

      const loadMarket = async ({ pageOverride = 0, sizeOverride, overrides = {} } = {}) => {
        if (!workspace) return
        const seq = marketSeq.current + 1
        marketSeq.current = seq
        const nextGroup = overrides.group !== undefined ? overrides.group : group
        const nextSub = overrides.sub !== undefined ? overrides.sub : sub
        const nextKeyword = overrides.keyword !== undefined ? overrides.keyword : applied
        const nextSize = sizeOverride !== undefined ? sizeOverride : pageSize
        setLoading(true); setError('')
        try {
          const params = new URLSearchParams({ workspace, page: String(pageOverride), size: String(nextSize) })
          if (nextGroup && nextGroup !== 'all') params.set('categoryGroup', nextGroup)
          if (nextSub) params.set('category', nextSub)
          if (nextKeyword) params.set('keyword', nextKeyword)
          const payload = await api('/api/skill-market?' + params.toString())
          if (marketSeq.current !== seq) return
          setItems(payload.items || [])
          setPage(typeof payload.page === 'number' ? payload.page : pageOverride)
          setTotal(typeof payload.totalElements === 'number' ? payload.totalElements : (payload.items || []).length)
          setHasMore(Boolean(payload.hasMore))
        } catch (cause) {
          if (marketSeq.current !== seq) return
          setError(cause.message)
        } finally {
          if (marketSeq.current === seq) setLoading(false)
        }
      }

      const loadCache = async () => {
        if (!workspace) return
        try {
          const data = await api('/api/skills?workspace=' + encodeURIComponent(workspace))
          setCache(data)
          // Deploy state is tracked per skill; keep only skills that still
          // belong to a bundle, so a skill dropped from an updated package does
          // not linger invisibly in the next save.
          if (Array.isArray(data.bundles)) {
            const known = new Set()
            for (const bundle of data.bundles) for (const skill of bundle.skills) known.add(skill.name)
            setSelected(new Set((data.installed || []).filter((name) => known.has(name))))
          } else {
            setSelected(new Set(data.installed || []))
          }
        } catch (cause) {
          setError(cause.message)
        }
      }

      React.useEffect(() => {
        if (!workspace) return
        if (signedIn === false) {
          // Browsing the market needs the platform account; never render the raw
          // English auth error in the tab header while signed out. Local skills
          // (installed / bundled) still work, so keep loading them.
          setItems([])
          setTotal(0)
          setHasMore(false)
          setLoading(false)
          setError('')
          loadCache()
          return
        }
        loadGroups()
        loadMarket({ pageOverride: 0 })
        loadCache()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [workspace, signedIn])

      React.useEffect(() => {
        if (!detail) return undefined
        const onKeyDown = (event) => { if (event.key === 'Escape') setDetail(null) }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [detail])

      const chooseGroup = (key) => {
        setGroup(key)
        setSub('')
        loadMarket({ pageOverride: 0, overrides: { group: key, sub: '' } })
      }

      const chooseSub = (key) => {
        setSub(key)
        loadMarket({ pageOverride: 0, overrides: { group, sub: key } })
      }

      const search = () => {
        setApplied(query)
        loadMarket({ pageOverride: 0, overrides: { group, sub, keyword: query } })
      }

      const download = async (item) => {
        setBusy('dl-' + item.id); setError(''); setToast('')
        try {
          await api('/api/skill-market/download', {
            method: 'POST',
            body: JSON.stringify({
              id: item.id,
              version: item.version || '',
              name: item.name || '',
              description: item.description || '',
              icon: item.icon || '',
              folders: item.folders || [],
            }),
          })
          setToast(item.updateAvailable ? '已更新到最新版本' : '已下载到本地缓存')
          await loadMarket({ pageOverride: page })
          await loadCache()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy('')
        }
      }

      /** One market package is one checkbox: install or remove all of its skills together. */
      const toggleBundle = (bundle) => setSelected((previous) => {
        const names = bundle.skills.map((skill) => skill.name)
        const install = !names.every((name) => previous.has(name))
        const next = new Set(previous)
        for (const name of names) {
          if (install) next.add(name)
          else next.delete(name)
        }
        return next
      })

      const save = async () => {
        if (!workspace) return
        setBusy('save'); setError(''); setToast('')
        try {
          const result = await api('/api/skills/apply', { method: 'POST', body: JSON.stringify({ workspace, skills: [...selected] }) })
          const parts = ['已部署 ' + ((result.installed || []).length) + ' 个技能']
          if (result.removed && result.removed.length) parts.push('移除 ' + result.removed.length)
          setToast(parts.join('，'))
          await loadCache()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy('')
        }
      }

      if (!workspace) {
        return h(EmptyState, { icon: 'folder', title: '请先选择工作区', desc: '技能按工作区安装，选择工作区后即可浏览并部署。' })
      }

      const currentGroup = groups.find((entry) => entry.key === group) || null
      const subs = currentGroup && Array.isArray(currentGroup.subCategories) ? currentGroup.subCategories : []
      const bundles = cache && Array.isArray(cache.bundles) ? cache.bundles : []
      const marketBundles = bundles.filter((bundle) => !bundle.local)
      const localBundles = bundles.filter((bundle) => bundle.local)
      const cachedSkillCount = marketBundles.reduce((total, bundle) => total + bundle.skillCount, 0)
      const installedCount = cache && Array.isArray(cache.installed) ? cache.installed.length : 0

      /** Open the side drawer now and enrich it with the platform's full card. */
      const loadOfficial = (seed, marketId) => {
        api('/api/skill-market/item?id=' + encodeURIComponent(marketId))
          .then((data) => {
            if (!data || !data.item) return
            setDetail((previous) => (previous && previous.key === seed.key ? { ...previous, official: data.item } : previous))
          })
          .catch(() => { /* the drawer still renders from cache metadata */ })
      }

      const openMarketDetail = (item) => {
        const bundle = bundles.find((entry) => entry.id === 'market:' + item.id) || null
        const seed = { key: 'market:' + item.id, item, bundle }
        setDetail(seed)
        if (!item.local) loadOfficial(seed, String(item.id))
      }

      const openBundleDetail = (bundle) => {
        const marketId = bundle.market ? String(bundle.id).replace(/^market:/, '') : ''
        const item = (marketId && items.find((entry) => String(entry.id) === marketId))
          || (bundle.local ? { local: true, name: bundle.title, description: bundle.description, folders: bundle.folders, skillCount: bundle.skillCount } : null)
        const seed = { key: 'bundle:' + bundle.id, item, bundle }
        setDetail(seed)
        if (marketId) loadOfficial(seed, marketId)
      }

      const modeItems = [{ key: 'market', label: '市场技能' }, { key: 'downloaded', label: '已下载 ' + marketBundles.length }]

      const modeBar = h('div', { className: 'yy-toolbar' },
        h(Segmented, { items: modeItems, value: mode, onChange: (key) => { setMode(key); if (key === 'downloaded') loadCache() }, label: '技能来源' }),
        h('span', { className: 'yy-spacer' }),
        signedIn === false
          ? h('span', { className: 'yy-inline' },
              h('span', { className: 'yy-hint' }, '未登录：登录后可浏览并安装市场技能'),
              onOpenAccount
                ? h(Btn, { size: 'sm', onClick: onOpenAccount }, '去登录')
                : null)
          : error
            ? h('span', { className: 'yy-hint', style: { color: 'var(--yy-danger)' } }, friendlyErrorText(error))
            : toast
              ? h('span', { className: 'yy-hint' }, toast)
              : null,
      )

      const marketPane = h('div', { className: 'yy-enter' },
        groups.length > 0
          ? h('div', { className: 'yy-pills', style: { padding: '10px 16px', borderBottom: '0.5px solid var(--yy-stroke)' } },
              groups.map((entry) => h('button', {
                key: entry.key,
                type: 'button',
                onClick: () => chooseGroup(entry.key),
                'aria-pressed': group === entry.key ? 'true' : 'false',
                className: cx('yy-pill', group === entry.key ? 'is-on' : null),
              }, (entry.icon ? entry.icon + ' ' : '') + entry.name + ' ' + (entry.skillCount ? entry.skillCount : ''))))
          : null,

        subs.length > 0
          ? h('div', { className: 'yy-pills', style: { padding: '10px 16px', borderBottom: '0.5px solid var(--yy-stroke)' } },
              [{ key: '', name: '全部子类' }, ...subs].map((entry) => h('button', {
                key: entry.key || 'all',
                type: 'button',
                onClick: () => chooseSub(entry.key),
                'aria-pressed': sub === entry.key ? 'true' : 'false',
                className: cx('yy-pill', sub === entry.key ? 'is-on' : null),
              }, (entry.icon ? entry.icon + ' ' : '') + entry.name)))
          : null,

        h('div', { className: 'yy-toolbar' },
          h('span', { className: 'yy-search' },
            h('span', { className: 'yy-search__icon' }, h(Icon, { name: 'search', size: 13 })),
            h('input', {
              value: query,
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') search() },
              placeholder: '搜索技能名称 / 描述 / 标签，回车搜索',
              className: 'yy-input',
            })),
          h(Btn, { onClick: search, disabled: loading }, '搜索'),
          h(Btn, { variant: 'quiet', icon: 'refresh', onClick: () => loadMarket({ pageOverride: page }), disabled: loading }, loading ? '刷新中…' : '刷新'),
        ),

        items.length === 0
          ? loading
            ? h(Skeleton, { rows: 4 })
            : signedIn === false
              ? h(EmptyState, {
                  icon: 'user',
                  title: '未登录：登录后可浏览技能市场。',
                  desc: '已下载的技能仍然可以管理。',
                  action: onOpenAccount ? h(Btn, { size: 'sm', variant: 'primary', onClick: onOpenAccount }, '去登录') : null,
                })
              : h(EmptyState, { icon: 'search', title: '没有匹配的技能。', desc: '换个关键词或分类试试，也可以清空搜索条件。' })
          : h('div', { className: 'yy-skills-scroll' },
            h('div', { className: 'yy-list' }, items.map((item) => h('div', {
              key: item.id,
              className: 'yy-listrow yy-listrow--stacked yy-listrow--link',
              onClick: () => openMarketDetail(item),
            },
              h('span', { className: 'yy-listrow__icon' }, displayIcon(item.icon)),
              h('span', { className: 'yy-listrow__main' },
                h('span', {
                  className: 'yy-listrow__title',
                  title: '查看技能包详情',
                },
                  h('span', null, item.name),
                  item.version ? h(Chip, { tone: 'idle' }, 'v' + item.version) : null,
                  item.skillCount > 1 ? h(Chip, { tone: 'idle' }, String(item.skillCount) + ' 个技能') : null,
                  item.cached ? h(Chip, { tone: 'strong' }, item.cachedVersion ? '已缓存 v' + item.cachedVersion : '已缓存') : null,
                  !item.cached && item.cachedCount > 0 ? h(Chip, { tone: 'warn' }, '部分缓存') : null,
                  item.deployed ? h(Chip, { tone: 'accent' }, '已部署') : null,
                  item.updateAvailable ? h(Chip, { tone: 'warn' }, '可更新') : null,
                ),
                (item.rating || item.downloads || item.invocations)
                  ? h('span', { className: 'yy-listrow__meta' },
                      [
                        item.rating ? '⭐' + Number(item.rating).toFixed(1) + (item.ratingCount ? '（' + fmtCount(item.ratingCount) + '）' : '') : '',
                        item.downloads ? '下载 ' + fmtCount(item.downloads) : '',
                        item.invocations ? '调用 ' + fmtCount(item.invocations) : '',
                      ].filter(Boolean).join(' · '))
                  : null,
                h('span', { className: 'yy-listrow__meta', style: { whiteSpace: 'nowrap' } }, item.description || '（无描述）'),
              ),
              !item.cached
                ? h(Btn, {
                    onClick: (event) => { event.stopPropagation(); download(item) },
                    disabled: busy === 'dl-' + item.id,
                    variant: item.downloaded ? 'default' : 'primary',
                  }, busy === 'dl-' + item.id ? '下载中…' : (item.downloaded ? '下载到缓存' : '下载'))
                : item.updateAvailable
                  ? h(Btn, {
                      onClick: (event) => { event.stopPropagation(); download(item) },
                      disabled: busy === 'dl-' + item.id,
                    }, busy === 'dl-' + item.id ? '更新中…' : '更新')
                  : null,
            )))),

        h('div', { className: 'yy-card__footer' },
          h('span', { className: 'yy-hint' }, '共 ' + total + ' 条'),
          h('select', {
            value: pageSize,
            onChange: (event) => {
              const size = Number(event.target.value)
              setPageSize(size)
              loadMarket({ pageOverride: 0, sizeOverride: size })
            },
            className: 'yy-select yy-select--sm',
            style: { width: 'auto' },
          }, [10, 20, 50, 100].map((size) => h('option', { key: size, value: size }, size + ' 条/页'))),
          h('span', { className: 'yy-spacer' }),
          h(Btn, { size: 'sm', variant: 'quiet', onClick: () => loadMarket({ pageOverride: Math.max(0, page - 1) }), disabled: loading || page <= 0 }, '上一页'),
          h('span', { className: 'yy-hint' }, (page + 1) + ' / ' + Math.max(1, Math.ceil(total / pageSize))),
          h(Btn, { size: 'sm', variant: 'quiet', onClick: () => loadMarket({ pageOverride: page + 1 }), disabled: loading || !hasMore }, '下一页'),
        ),
      )

      const globalSkills = (cache && Array.isArray(cache.global)) ? cache.global : []

      const downloadedPane = h('div', { className: 'yy-enter' },
        h('div', { className: 'yy-toolbar' },
          h('span', { className: 'yy-hint' },
            '已下载 ' + marketBundles.length + ' 个技能包（包含 ' + cachedSkillCount + ' 个技能）'
            + (localBundles.length ? '，本工作区已有 ' + localBundles.length + ' 个' : '')
            + '，已部署 ' + installedCount + ' 个'
            + (globalSkills.length ? '，全局 ' + globalSkills.length + ' 个' : '')),
          h('span', { className: 'yy-spacer' }),
          h('span', { className: 'yy-hint' }, '按技能包勾选，保存后整包部署或整包移除'),
          h(Btn, { size: 'sm', variant: 'quiet', icon: 'refresh', onClick: loadCache }, '刷新'),
          h(Btn, { size: 'sm', variant: 'primary', onClick: save, disabled: Boolean(busy), busy: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
        ),
        h('div', { className: 'yy-skills-scroll' },
          globalSkills.length > 0
            ? h('div', { className: 'yy-list' }, globalSkills.map((skill) => h('div', {
              key: 'global:' + skill.name,
              className: 'yy-listrow',
              style: { alignItems: 'flex-start' },
            },
              h('span', { className: 'yy-listrow__icon' }, '★'),
              h('span', { className: 'yy-listrow__main' },
                h('span', { className: 'yy-listrow__title' },
                  skill.name,
                  h(Chip, { tone: 'strong' }, '全局'),
                  h('span', { className: 'yy-hint' }, '插件自带 · 所有工作区可用 · 不可卸载'),
                ),
                h('span', { className: 'yy-listrow__meta' }, skill.description || ''),
              ),
            )))
          : null,
        bundles.length === 0
          ? (globalSkills.length > 0 ? null : h(EmptyState, { icon: 'package', title: '还没有下载任何技能', desc: '先到「市场技能」下载，再回到这里部署到当前工作区。' }))
          : h('div', { className: 'yy-list' }, bundles.map((bundle) => {
              const names = bundle.skills.map((skill) => skill.name)
              const deployed = names.filter((name) => selected.has(name))
              const allSelected = names.length > 0 && deployed.length === names.length
              const summary = bundle.description || (bundle.skills[0] && bundle.skills[0].description) || ''
              return h('label', {
                key: bundle.id,
                className: 'yy-listrow yy-listrow--link',
                style: { alignItems: 'flex-start', cursor: 'pointer' },
              },
                h('input', { type: 'checkbox', checked: allSelected, onChange: () => toggleBundle(bundle), className: 'yy-check' }),
                h('span', { className: 'yy-listrow__icon' }, displayIcon(bundle.icon)),
                h('span', { className: 'yy-listrow__main' },
                  h('span', { className: 'yy-listrow__title' },
                    bundle.title,
                    bundle.skillCount > 1 ? h(Chip, { tone: 'idle' }, String(bundle.skillCount) + ' 个技能') : null,
                    bundle.version ? h(Chip, { tone: 'idle' }, 'v' + bundle.version) : null,
                    bundle.local ? h(Chip, { tone: 'idle' }, '本工作区已有') : null,
                    allSelected
                      ? h(Chip, { tone: 'accent' }, '已部署')
                      : deployed.length > 0
                        ? h(Chip, { tone: 'warn' }, '部分部署 ' + deployed.length + '/' + names.length)
                        : null,
                  ),
                  h('span', { className: 'yy-listrow__meta', style: { whiteSpace: 'nowrap' } }, summary || '（无描述）'),
                ),
                h(Btn, {
                  size: 'sm',
                  variant: 'quiet',
                  title: '查看技能包详情',
                  onClick: (event) => { event.preventDefault(); event.stopPropagation(); openBundleDetail(bundle) },
                }, '详情'),
              )
            })),
        ),
        h('p', { className: 'yy-card__footnote', style: { padding: '10px 16px 14px', margin: 0 } },
          '技能包整包部署到 ' + workspace + '\\.dsh\\skills；取消勾选整包并保存会统一移除包内全部技能。'
          + (localBundles.length ? '「本工作区已有」是本目录中原本就存在的技能，勾选保存后会纳入插件管理。' : '')),
      )

      return h('div', { className: 'yy-skills-editor' },
        h(ErrorBanner, { message: error, onRetry: mode === 'market' ? () => loadMarket({ pageOverride: page }) : loadCache, onDismiss: () => setError('') }),
        embedded
          ? h('div', { className: 'yy-skills-pane' }, modeBar, mode === 'market' ? marketPane : downloadedPane)
          : h(Card, {
            title: '技能',
            icon: 'spark',
            desc: '把用友市场缓存的技能安装到当前工作区的 .dsh/skills；只影响这个工作区。',
            bodyClassName: 'yy-card__body--flush-stack',
          },
            h('div', { className: 'yy-skills-pane' }, modeBar, mode === 'market' ? marketPane : downloadedPane),
          ),
      )
    }

    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        console.error('[yonyou] panel render failed', error)
      }
      render() {
        if (this.state.error) {
          const message = String((this.state.error && this.state.error.stack) || this.state.error)
          return h('div', { className: 'yy-root', style: { height: 'auto', padding: 16 } },
            h(Styles),
            h('div', { className: 'yy-banner yy-banner--error', role: 'alert' },
              h('span', { className: 'yy-banner__icon' }, h(Icon, { name: 'alert', size: 16 })),
              h('div', { className: 'yy-banner__body' },
                h('div', { className: 'yy-banner__title' }, '用友交付面板加载失败：'),
                h('div', { className: 'yy-error-text' }, message),
              ),
            ),
          )
        }
        return this.props.children
      }
    }

    /* ------------------------------ shared controls ---------------------------- */

    function ModelPicker({ models, value, onChange, disabled }) {
      if (!models || models.length === 0) return null
      return h('select', {
        value: value || (models[0] && models[0].id) || '',
        onChange: (event) => onChange(event.target.value),
        disabled: Boolean(disabled),
        title: 'AI 修饰使用的模型',
        className: 'yy-select yy-select--sm',
        style: { width: 'auto', maxWidth: 170 },
      }, models.map((item) => h('option', { key: item.id, value: item.id }, item.name || item.id)))
    }

    function PolishButton({ onClick, busy, disabled }) {
      return h(Btn, {
        size: 'sm',
        variant: 'quiet',
        icon: 'spark',
        onClick,
        disabled: Boolean(disabled || busy),
        busy,
        title: 'AI修饰',
        ariaLabel: 'AI修饰',
      })
    }

    function Panel({ title, icon, count, right, children }) {
      return h('section', { className: 'yy-card' },
        h('header', { className: 'yy-card__head' },
          icon ? h('span', { className: 'yy-card__icon' }, icon) : null,
          h('div', { className: 'yy-card__heading' },
            h('h2', { className: 'yy-card__title' }, title, count !== undefined && count !== null ? h(Chip, { tone: 'strong' }, count) : null),
          ),
          right ? h('div', { className: 'yy-card__actions' }, right) : null,
        ),
        h('div', { className: 'yy-card__body yy-card__body--flush' }, children),
      )
    }

    function pills(items, active, onPick) {
      return h('div', { className: 'yy-pills', role: 'group' }, items.map((item) => h('button', {
        key: item.key,
        type: 'button',
        onClick: () => onPick(item.key),
        'aria-pressed': active === item.key ? 'true' : 'false',
        className: cx('yy-pill', active === item.key ? 'is-on' : null),
      }, item.label)))
    }

    function smallBtn(label, onClick, opts = {}) {
      return h(Btn, {
        size: 'sm',
        variant: opts.primary ? 'primary' : opts.danger ? 'danger' : 'default',
        onClick,
        disabled: Boolean(opts.disabled),
      }, label)
    }

    /* ------------------------------ main settings page ------------------------ */

    function Page(props) {
      const ctx = props && props.ctx
      const uiWorkspace = ctx ? ctx.uiWorkspace : undefined

      const [view, setView] = React.useState('workspace')
      const [tab, setTab] = React.useState('account')
      // Skill detail popup state: owned here so the popup renders at page level.
      const [skillDetail, setSkillDetail] = React.useState(null)
      const [account, setAccount] = React.useState(null)
      const [workspaces, setWorkspaces] = React.useState([])
      const [workspace, setWorkspace] = React.useState(() => {
        try { return localStorage.getItem(WORKSPACE_KEY) || '' } catch { return '' }
      })
      const [state, setState] = React.useState(null)
      const [knowledge, setKnowledge] = React.useState(null)
      const [selected, setSelected] = React.useState(() => new Set())
      const [form, setForm] = React.useState({ platformBaseUrl: '', autoLogin: false, autoSync: false, bases: '', port: 8735, contextWindows: {} })
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      // Save confirmations: a toast pinned to the tab page's top-right corner,
      // mounted by the page shell outside the skills card.
      const [toast, setToast] = React.useState('')
      React.useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(() => setToast(''), 4200)
        return () => clearTimeout(timer)
      }, [toast])
      const [userMemory, setUserMemory] = React.useState('')
      const [projectMemory, setProjectMemory] = React.useState('')
      // A failed /api/memory read must not let the empty textarea overwrite the
      // file on disk: save only after this scope loaded successfully at least once.
      const userMemoryLoaded = React.useRef(false)
      const projectMemoryLoaded = React.useRef(false)
      const [copyTo, setCopyTo] = React.useState('')
      const [openapiStatus, setOpenapiStatus] = React.useState(null)
      const [openapiForm, setOpenapiForm] = React.useState({ baseUrl: '', appKey: '', appSecret: '', tenantId: '' })
      const [openapiNote, setOpenapiNote] = React.useState('')
      const [importOpen, setImportOpen] = React.useState(false)
      const [importFile, setImportFile] = React.useState(null)
      const [importPath, setImportPath] = React.useState('')
      const [importOverwrite, setImportOverwrite] = React.useState(false)
      const [importNotice, setImportNotice] = React.useState('')
      const [models, setModels] = React.useState([])
      const [polishModel, setPolishModel] = React.useState(readPolishModel)
      const scrollRef = React.useRef(null)
      useWheelFallback(scrollRef)

      const run = async (key, action) => {
        setBusy(key); setError('')
        try { return await action() } catch (cause) { setError(cause.message || String(cause)); return undefined } finally { setBusy('') }
      }
      const remember = (value) => { setWorkspace(value); try { localStorage.setItem(WORKSPACE_KEY, value) } catch {} }
      const choosePolishModel = (value) => { setPolishModel(value); writePolishModel(value) }

      const loadAccount = () => run('account', async () => setAccount(await api('/api/account')))

      const loadWorkspaces = () => run('workspaces', async () => {
        const result = await apiWorkspaces()
        const list = result.workspaces || []
        setWorkspaces(list)
        const next = workspace && list.some((item) => item.path === workspace) ? workspace : (list[0] && list[0].path) || ''
        if (next) remember(next)
        return next
      })

      const loadWorkspace = (path) => run('workspace', async () => {
        if (!path) return
        const [workspaceInfo, options] = await Promise.all([
          api('/api/workspace?path=' + encodeURIComponent(path)),
          api('/api/knowledge/options?workspace=' + encodeURIComponent(path)),
        ])
        setState(workspaceInfo)
        setKnowledge(options)
        setSelected(new Set((options.options || []).filter((option) => option.bound).map((option) => option.id)))
      })

      const pickImportFile = (event) => readZipFile(event, setImportFile, setImportNotice)

      const importPack = () => run('import', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        if (!importFile && !importPath.trim()) throw new Error('请选择 ZIP 文件或填写本地路径')
        const payload = importFile ? { dataBase64: importFile.dataBase64 } : { path: importPath.trim() }
        payload.overwrite = importOverwrite
        const result = await api('/api/knowledge/import-local', { method: 'POST', body: JSON.stringify(payload) })
        setImportNotice('已导入「' + result.name + '」r' + result.revision + (result.warnings && result.warnings.length ? '；提示：' + result.warnings.join('；') : ''))
        setImportOpen(false)
        setImportFile(null)
        setImportPath('')
        await loadWorkspace(workspace)
      })

      const removeLocal = (option) => {
        if (!window.confirm('删除本地知识库「' + option.name + '」？会同时解除所有工作区的绑定。')) return
        return run('remove-' + option.id, async () => {
          await api('/api/knowledge/local/remove', { method: 'POST', body: JSON.stringify({ id: option.id, revision: option.revision }) })
          setNotice('已删除本地知识库「' + option.name + '」')
          await loadWorkspace(workspace)
        })
      }

      const loadSettings = () => api('/api/settings').then((value) => {
        setForm({
          platformBaseUrl: value.platformBaseUrl || '',
          autoLogin: value.autoLogin === true,
          contextWindows: value.contextWindows && typeof value.contextWindows === 'object' ? value.contextWindows : {},
          autoSync: Boolean(value.knowledge && value.knowledge.autoSync),
          bases: ((value.knowledge && value.knowledge.bases) || []).join(', '),
          port: value.port || 8735,
        })
      }).catch((cause) => setError(cause.message))

      React.useEffect(() => {
        loadAccount()
        loadSettings()
        api('/api/memory')
          .then((data) => { userMemoryLoaded.current = true; setUserMemory(data.user || '') })
          .catch(() => { userMemoryLoaded.current = false })
        api('/api/models').then((data) => setModels(data.models || [])).catch(() => {})
        loadWorkspaces().then((path) => path && loadWorkspace(path))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      React.useEffect(() => {
        if (!workspace) return
        projectMemoryLoaded.current = false
        api('/api/memory?workspace=' + encodeURIComponent(workspace))
          .then((data) => { projectMemoryLoaded.current = true; setProjectMemory(data.project || '') })
          .catch(() => setProjectMemory(''))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [workspace])

      React.useEffect(() => {
        if (!workspace) { setOpenapiStatus(null); return }
        api('/api/openapi?workspace=' + encodeURIComponent(workspace))
          .then((data) => {
            setOpenapiStatus(data)
            setOpenapiForm({ baseUrl: data.baseUrl || '', appKey: data.appKey || '', appSecret: '', tenantId: data.tenantId || '' })
          })
          .catch(() => setOpenapiStatus(null))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [workspace])

      const chooseWorkspace = async (path) => { remember(path); await loadWorkspace(path) }

      const chooseDirectory = async () => {
        if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== 'function') { setError('当前界面未提供目录选择服务'); return }
        try {
          const picked = await uiWorkspace.pickDirectory()
          if (picked) { await loadWorkspaces(); await chooseWorkspace(picked) }
        } catch (cause) { setError(cause.message) }
      }

      const toggleEnabled = () => run('toggle', async () => {
        if (!workspace) return
        const result = await api('/api/workspace', { method: 'POST', body: JSON.stringify({ path: workspace, enabled: !(state && state.enabled !== false) }) })
        setState((previous) => ({ ...(previous || {}), enabled: result.enabled }))
        setNotice(result.enabled ? '已为本工作区启用' : '已为本工作区禁用（知识工具不再生效）')
      })

      const toggle = (id) => setSelected((previous) => toggleSelected(previous, id))

      const bind = (sync) => run(sync ? 'bind' : 'save', async () => {
        if (!workspace) throw new Error('请先选择一个工作区')
        if (!knowledge) throw new Error('知识库选项尚未加载')
        const result = await api('/api/knowledge/bind', { method: 'POST', body: JSON.stringify({ workspace, bases: [...selected], sync }) })
        const parts = ['已绑定 ' + (result.bases.length || 0) + ' 个知识库']
        if (result.synced && result.synced.length) parts.push('新同步 ' + result.synced.length)
        if (result.cached && result.cached.length) parts.push('已缓存 ' + result.cached.length)
        if (result.errors && result.errors.length) parts.push('失败 ' + result.errors.length)
        setNotice(parts.join('，'))
        await loadWorkspace(workspace)
      })

      const unbind = () => run('unbind', async () => {
        await api('/api/knowledge/bind', { method: 'POST', body: JSON.stringify({ workspace, bases: [], sync: false }) })
        setNotice('已解除本工作区的知识库绑定')
        await loadWorkspace(workspace)
      })

      const resync = () => run('resync', async () => {
        const bases = (state && state.binding && state.binding.bases) || []
        await api('/api/knowledge/bind', { method: 'POST', body: JSON.stringify({ workspace, bases, sync: true }) })
        setNotice('已重新同步本工作区绑定的知识库')
        await loadWorkspace(workspace)
      })

      const saveUserMemory = () => {
        if (!userMemoryLoaded.current) { console.error('[yonyou] user memory not loaded; skip save'); return }
        return run('mem-user', async () => {
          await api('/api/memory', { method: 'POST', body: JSON.stringify({ scope: 'user', content: userMemory }) })
          setNotice('个人记忆已保存')
        })
      }

      const saveProjectMemory = () => run('mem-project', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        if (!projectMemoryLoaded.current) { console.error('[yonyou] project memory not loaded; skip save'); return }
        await api('/api/memory', { method: 'POST', body: JSON.stringify({ scope: 'project', workspace, content: projectMemory }) })
        setNotice('项目记忆已保存')
      })

      const polishMemory = (scope) => run('polish-' + scope, async () => {
        const content = scope === 'user' ? userMemory : projectMemory
        if (!content.trim()) throw new Error('先写点内容再修饰')
        if (scope === 'project' && !workspace) throw new Error('请先选择工作区')
        const result = await api('/api/memory/polish', { method: 'POST', body: JSON.stringify({ content, model: polishModel || undefined }) })
        if (scope === 'user') setUserMemory(result.content || '')
        else setProjectMemory(result.content || '')
        setNotice('已用 ' + (result.model || '模型') + ' 修饰，确认后点保存')
      })

      const saveOpenapi = () => run('openapi', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        const result = await api('/api/openapi', { method: 'POST', body: JSON.stringify({ ...openapiForm, workspace }) })
        setOpenapiStatus(result.status)
        setOpenapiForm((previous) => ({ ...previous, appSecret: '' }))
        setOpenapiNote('已保存到 ~/.dsh/yonyou/openapi.json，接入文件已写入工作区')
      })

      const syncOpenapi = () => run('openapi-sync', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        const result = await api('/api/openapi/sync', { method: 'POST', body: JSON.stringify({ workspace }) })
        setOpenapiStatus(result.status)
        setOpenapiNote('已同步 ' + (result.written || 0) + ' 个技能 .env（兼容旧技能；原文件备份为 .env.dsh-backup）；接入文件：' + ((result.status && result.status.envFile) || '未生成'))
      })

      const resetOpenapi = () => run('openapi-reset', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        const result = await api('/api/openapi', { method: 'POST', body: JSON.stringify({ reset: true, workspace }) })
        setOpenapiStatus(result.status)
        setOpenapiForm({ baseUrl: '', appKey: '', appSecret: '', tenantId: '' })
        setOpenapiNote('已清除当前工作区的 OpenAPI 配置与接入文件')
      })

      const testOpenapi = () => run('openapi-test', async () => {
        if (!workspace) throw new Error('请先选择工作区')
        const result = await api('/api/openapi/test', { method: 'POST', body: JSON.stringify({ workspace }) })
        if (result.status) setOpenapiStatus(result.status)
        setOpenapiNote('连接成功，appKey/appSecret 校验通过')
      })

      const copyConfig = () => run('copy', async () => {
        if (!copyTo) throw new Error('请选择目标工作区')
        await api('/api/workspace/copy', { method: 'POST', body: JSON.stringify({ from: workspace, to: copyTo }) })
        setNotice('已复制到 ' + copyTo)
      })

      const saveSettings = () => run('settings', async () => {
        const bases = form.bases.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean)
        await api('/api/settings', { method: 'POST', body: JSON.stringify({ platformBaseUrl: form.platformBaseUrl.trim(), autoLogin: Boolean(form.autoLogin), contextWindows: form.contextWindows, knowledge: { autoSync: Boolean(form.autoSync), bases } }) })
        setNotice('全局配置已提交：模型上下文长度立即生效；连接与知识库默认值仍会在插件重启后生效。')
      })

      const enabled = state ? state.enabled !== false : true
      const options = (knowledge && knowledge.options) || []
      const binding = state && state.binding
      const basesLabel = makeBasesLabel(options, binding)
      const current = state ? state.current !== false : false
      const signedIn = account && account.signedIn
      const byScope = options.reduce((groups, option) => {
        const key = option.scope || '其它'
        ;(groups[key] = groups[key] || []).push(option)
        return groups
      }, {})

      const tabItems = [
        { key: 'account', label: '账号', icon: 'user' },
        { key: 'skills', label: '技能', icon: 'spark' },
        { key: 'knowledge', label: '知识库', icon: 'book' },
        { key: 'memory', label: '记忆', icon: 'layers' },
        { key: 'openapi', label: '集成', icon: 'plug' },
        { key: 'other', label: '其他', icon: 'sliders' },
      ]
      const activeTab = view === 'workspace' ? tab : 'global'
      // Leaving the 技能 tab dismisses the skill detail popup (it belongs to that tab).
      React.useEffect(() => {
        if (activeTab !== 'skills') setSkillDetail(null)
      }, [activeTab])

      const header = h('header', { className: 'yy-appbar' },
        h('div', { className: 'yy-brand' },
          h('span', { className: 'yy-brand__mark' }, h(Mark, { size: 22 })),
          h('div', { className: 'yy-brand__text' },
            h('span', { className: 'yy-brand__title' }, '用友交付'),
            h('span', { className: 'yy-brand__sub' }, view === 'workspace' ? '工作区交付面板' : '全局配置'),
          ),
        ),
        view === 'workspace'
          ? h('div', { className: 'yy-context' },
              h('select', {
                value: workspace,
                onChange: (event) => chooseWorkspace(event.target.value),
                className: 'yy-select yy-select--sm',
                style: { flex: '1 1 220px', width: 'auto', maxWidth: 420 },
                'aria-label': '当前工作区',
              },
                workspaces.length === 0 ? h('option', { value: '' }, '（读取工作区…）') : null,
                workspaces.map((item) => h('option', { key: item.path, value: item.path }, item.title + ' — ' + item.path)),
              ),
              h(Btn, { size: 'sm', variant: 'quiet', icon: 'folder', onClick: chooseDirectory }, '添加…'),
              h(Switch, { on: enabled, onClick: toggleEnabled, title: '启用或禁用当前工作区', disabled: !workspace || busy === 'toggle' }),
            )
          : h('div', { className: 'yy-context' },
              h(Chip, { tone: 'idle' }, '跨工作区默认配置'),
            ),
        h('div', { className: 'yy-actions' },
          h(Chip, { tone: signedIn ? 'ok' : 'idle', dot: true }, signedIn ? '已登录' : '未登录'),
          view === 'workspace'
            ? h('span', { className: 'yy-hint' }, '/ 全局配置')
            : null,
          view === 'workspace'
            ? h(Btn, { size: 'sm', variant: 'quiet', onClick: () => setView('global') }, '全局设置')
            : h(Btn, { size: 'sm', variant: 'quiet', onClick: () => setView('workspace') }, '← 返回工作区'),
        ),
      )

      const tabs = h('nav', { className: 'yy-tabsbar' },
        h(Tabs, {
          items: view === 'workspace' ? tabItems : [{ key: 'global', label: '全局配置', icon: 'globe' }],
          value: activeTab,
          onChange: (key) => { if (view === 'workspace') setTab(key) },
          ariaLabel: '用友交付设置页签',
          idPrefix: 'yy-settings',
        }),
      )

      const scopeTitle = (scope) => (scope === 'SYSTEM' ? '平台知识库' : scope === 'USER' ? '个人知识库' : scope === 'local' ? '本地导入' : scope)

      const optionRow = (option) => h('label', {
        key: option.id,
        className: cx('yy-listrow yy-listrow--link', option.revisionId ? null : 'is-disabled'),
        style: {
          alignItems: 'flex-start',
          cursor: option.revisionId ? 'pointer' : 'not-allowed',
          opacity: option.revisionId ? 1 : 0.55,
          background: selected.has(option.id) ? 'color-mix(in srgb, var(--yy-text) 3.5%, transparent)' : undefined,
        },
      },
        h('input', {
          type: 'checkbox',
          checked: selected.has(option.id),
          disabled: !option.revisionId,
          onChange: () => toggle(option.id),
          className: 'yy-check',
        }),
        h('span', { className: 'yy-listrow__main' },
          h('span', { className: 'yy-listrow__title' },
            option.name,
            h(Chip, { tone: 'idle' }, '#' + option.id),
            option.synced ? h(Chip, { tone: 'ok' }, '已同步') : null,
            option.bound ? h(Chip, { tone: 'accent' }, '已绑定') : null,
          ),
          h('span', { className: 'yy-listrow__meta' },
            [option.description || '', option.revision ? 'rev ' + option.revision : '', option.bytes ? (option.bytes / 1024).toFixed(0) + ' KB' : ''].filter(Boolean).join(' · ')),
        ),
        option.local
          ? h('span', { className: 'yy-inline', style: { flex: 'none' } },
              h(Chip, { tone: 'strong' }, '本地'),
              h(Btn, {
                size: 'sm',
                variant: 'quiet',
                onClick: (event) => { event.preventDefault(); event.stopPropagation(); removeLocal(option) },
              }, '删除'))
          : null,
      )

      const knowledgeTab = h(Card, {
        title: '绑定知识库',
        icon: 'book',
        desc: '勾选要绑定到当前工作区的用友知识库；点「保存」立即生效，只下载新勾选的库。',
        count: binding ? '已绑定 ' + (binding.bases.length || 0) : null,
        right: binding
          ? h('span', { className: 'yy-inline' },
              h(Chip, {
                tone: current ? 'ok' : 'warn',
                dot: true,
                title: current ? '本地缓存与当前绑定一致' : '绑定在最近一次同步后有变化，建议重新同步',
              }, current ? '已同步' : '待同步'))
          : null,
        bodyClassName: 'yy-card__body--flush-stack',
      },
        options.length === 0
          ? busy
            ? h(Skeleton, { rows: 3 })
            : h(EmptyState, { icon: 'book', title: '没有可选知识库。', desc: '请确认账号已登录且具备知识库权限。' })
          : Object.keys(byScope).map((scope) => h('div', { key: scope, className: 'yy-scope' },
              h('div', { className: 'yy-section-head' }, scopeTitle(scope), h('span', { className: 'yy-hint' }, String(byScope[scope].length) + ' 个')),
              h('div', { className: 'yy-list' }, byScope[scope].map(optionRow)),
            )),
        importOpen
          ? h('div', { className: 'yy-import', style: { margin: '0 16px 12px' } },
              h('p', { className: 'yy-hint' }, '导入用 knowledge-pack-builder 生成的 ZIP（含 manifest.json / wiki / sources）。也可以直接填本地路径。'),
              h('div', { className: 'yy-inline' },
                h('input', { type: 'file', accept: '.zip', onChange: pickImportFile, style: { fontSize: 12, flex: 'none', maxWidth: 200 } }),
                h('input', {
                  value: importPath,
                  onChange: (event) => setImportPath(event.target.value),
                  placeholder: '或填写本地 ZIP 完整路径，例如 D:\\kb\\my-kb-r1.zip',
                  className: 'yy-input',
                  style: { flex: '1 1 220px' },
                  spellCheck: false,
                })),
              h('label', { className: 'yy-inline', style: { fontSize: 12, color: 'var(--yy-text-3)' } },
                h('input', { type: 'checkbox', checked: importOverwrite, onChange: (event) => setImportOverwrite(event.target.checked), className: 'yy-check' }),
                '覆盖已存在的同版本（id + revision）'),
              h('div', { className: 'yy-inline' },
                h(Btn, { onClick: importPack, disabled: busy === 'import', busy: busy === 'import', variant: 'primary' }, busy === 'import' ? '导入中…' : '开始导入'),
                h(Btn, { onClick: () => setImportOpen(false) }, '取消'),
                importNotice ? h('span', { className: 'yy-hint' }, importNotice) : null,
              ),
            )
          : null,
        h('div', { className: 'yy-card__footer', style: { borderTop: '0.5px solid var(--yy-stroke)' } },
          h(Btn, { onClick: () => bind(true), disabled: Boolean(busy) || !workspace || !knowledge, busy: busy === 'bind', variant: 'primary' }, busy === 'bind' ? '保存中…' : '保存'),
          h(Btn, { onClick: () => { setImportOpen(!importOpen); setImportNotice('') }, disabled: Boolean(busy) }, importOpen ? '收起导入' : '导入本地包'),
          h('span', { className: 'yy-spacer' }),
          h('span', { className: 'yy-hint' }, '保存会立即同步新勾选的知识库'),
        ),
      )

      const memoryTab = h('div', { className: 'yy-stack' },
        h(Card, {
          title: '项目记忆',
          icon: 'layers',
          count: '当前工作区',
          desc: '记录本工作区的接口约定、常用命名与注意事项，保存后注入模型。',
          right: [
            h(ModelPicker, { models, value: polishModel, onChange: choosePolishModel, disabled: busy === 'polish-project' }),
            h(PolishButton, { onClick: () => polishMemory('project'), busy: busy === 'polish-project' }),
            smallBtn(busy === 'mem-project' ? '保存中…' : '保存', saveProjectMemory, { primary: true, disabled: busy === 'mem-project' }),
          ],
        },
          h('textarea', {
            value: projectMemory,
            onChange: (event) => setProjectMemory(event.target.value),
            rows: 10,
            placeholder: '记录当前工作区的接口约定、常用命名、注意事项…',
            className: 'yy-textarea',
            style: { minHeight: 180 },
          }),
          h('p', { className: 'yy-hint' }, '文件：<工作区>/.dsh/yonyou/MEMORY.md · 会注入模型（最多 500 字）'),
        ),
        h(Card, {
          title: '个人记忆',
          icon: 'user',
          count: '跨工作区',
          desc: '所有工作区生效的长期偏好，保存后注入模型。',
          right: [
            h(ModelPicker, { models, value: polishModel, onChange: choosePolishModel, disabled: busy === 'polish-user' }),
            h(PolishButton, { onClick: () => polishMemory('user'), busy: busy === 'polish-user' }),
            smallBtn(busy === 'mem-user' ? '保存中…' : '保存', saveUserMemory, { primary: true, disabled: busy === 'mem-user' }),
          ],
        },
          h('textarea', {
            value: userMemory,
            onChange: (event) => setUserMemory(event.target.value),
            rows: 10,
            placeholder: '所有工作区生效的长期偏好，例如：回答尽量用要点；数字带单位；不确定时先说明。',
            className: 'yy-textarea',
            style: { minHeight: 180 },
          }),
          h('p', { className: 'yy-hint' }, '文件：~/.dsh/yonyou/USER.md · 会注入模型（最多 500 字）'),
        ),
      )

      const openapiTab = h(Card, {
        title: 'OpenAPI 集成（当前工作区）',
        icon: 'plug',
        count: openapiStatus ? (openapiStatus.configured ? '已配置' : '未配置') : null,
        desc: '只对当前工作区生效。保存后自动写入工作区接入文件 .dsh/yonyou/openapi.env（YONYOU_OPENAPI_BASE_URL / APP_KEY / APP_SECRET / TENANT_ID）；技能与 yonyou_openapi_credentials 工具直接读取该文件，无需自行获取 token。',
      },
        h(Field, { label: 'base_url', hint: 'BIP 环境地址，例如 https://your-domain.yonyoucloud.com' },
          h('input', { value: openapiForm.baseUrl, onChange: (event) => setOpenapiForm({ ...openapiForm, baseUrl: event.target.value }), className: 'yy-input', spellCheck: false })),
        h(Field, { label: 'app_key' },
          h('input', { value: openapiForm.appKey, onChange: (event) => setOpenapiForm({ ...openapiForm, appKey: event.target.value }), className: 'yy-input', spellCheck: false })),
        h(Field, { label: 'app_secret', hint: openapiStatus && openapiStatus.appSecretSet ? '已保存；留空保持不变' : '按工作区保存在 ~/.dsh/yonyou/openapi.json' },
          h('input', {
            type: 'password',
            value: openapiForm.appSecret,
            onChange: (event) => setOpenapiForm({ ...openapiForm, appSecret: event.target.value }),
            className: 'yy-input',
            spellCheck: false,
            placeholder: openapiStatus && openapiStatus.appSecretSet ? '••••••••' : '',
          })),
        h(Field, { label: 'tenant_id（可选）', hint: '业务接口路径里的租户 ID；写入接入文件的 YONYOU_OPENAPI_TENANT_ID。' },
          h('input', { value: openapiForm.tenantId, onChange: (event) => setOpenapiForm({ ...openapiForm, tenantId: event.target.value }), className: 'yy-input', spellCheck: false })),
        openapiStatus && openapiStatus.configured && openapiStatus.envFile
          ? h('p', { className: 'yy-hint' }, '接入文件：' + openapiStatus.envFile)
          : null,
        openapiNote ? h('p', { className: 'yy-hint' }, openapiNote) : null,
        h('div', { className: 'yy-inline', style: { marginTop: 2 } },
          h(Btn, { onClick: saveOpenapi, disabled: busy === 'openapi', busy: busy === 'openapi', variant: 'primary' }, busy === 'openapi' ? '保存中…' : '保存配置'),
          h(Btn, { onClick: testOpenapi, disabled: busy === 'openapi-test', busy: busy === 'openapi-test' }, busy === 'openapi-test' ? '测试中…' : '测试连通性'),
          h(Btn, { onClick: syncOpenapi, disabled: busy === 'openapi-sync' || !(openapiStatus && openapiStatus.configured), busy: busy === 'openapi-sync' }, busy === 'openapi-sync' ? '同步中…' : '同步到技能 .env（兼容）'),
          h(Btn, { onClick: resetOpenapi, disabled: busy === 'openapi-reset', variant: 'danger' }, '清除配置'),
        ),
      )

      const otherTab = h('div', { className: 'yy-stack' },
        h(Card, {
          title: '本工作区状态',
          icon: 'sliders',
          desc: '工作区：' + (workspace || '未选择'),
          bodyClassName: 'yy-card__body--flush',
        },
          h('div', { className: 'yy-list' },
            h(Row, { label: '启用状态' }, h('span', { className: 'yy-inline' }, h(Chip, { tone: enabled ? 'ok' : 'idle', dot: true }, enabled ? '已启用' : '已禁用'))),
            h(Row, { label: '绑定知识库' }, h('span', { className: 'yy-hint', style: { color: 'var(--yy-text)' } }, basesLabel(binding && binding.bases))),
            h(Row, { label: '同步状态' }, h('span', { className: 'yy-inline' }, h(Chip, { tone: binding && current ? 'ok' : binding ? 'warn' : 'idle', dot: true }, binding ? (current ? '已同步' : '待同步') : '未绑定'))),
            h(Row, { label: '缓存目录' }, h('span', { className: 'yy-mono' }, '~/.dsh/yonyou/knowledge/packs/')),
          ),
          h('div', { className: 'yy-card__footer' },
            h(Btn, { onClick: resync, disabled: Boolean(busy) || !binding || !binding.bases.length, busy: busy === 'resync' }, busy === 'resync' ? '同步中…' : '重新同步'),
            h(Btn, { onClick: unbind, disabled: Boolean(busy) || !binding || !binding.bases.length, variant: 'danger' }, '解除绑定'),
          ),
        ),
        h(Card, {
          title: '复制配置到其他工作区',
          icon: 'folder',
          desc: '把当前工作区的知识库绑定、启用状态和已部署技能复制到目标工作区。',
        },
          h('div', { className: 'yy-inline' },
            h('select', {
              value: copyTo,
              onChange: (event) => setCopyTo(event.target.value),
              className: 'yy-select',
              style: { flex: '1 1 220px', maxWidth: 360, width: 'auto' },
              'aria-label': '目标工作区',
            },
              h('option', { value: '' }, '选择目标工作区…'),
              workspaces.filter((item) => item.path !== workspace).map((item) => h('option', { key: item.path, value: item.path }, item.title + ' — ' + item.path)),
            ),
            h(Btn, { onClick: copyConfig, disabled: busy === 'copy' || !copyTo, busy: busy === 'copy' }, busy === 'copy' ? '复制中…' : '复制'),
          ),
        ),
      )

      const accountCard = h(Card, {
        title: '账号',
        icon: 'user',
        desc: '模型调用与知识库共用同一个用友账号会话；到期后需要重新登录。',
      },
        h('div', { className: 'yy-inline' },
          h('span', { className: 'yy-text' }, signedIn ? ((account.user && account.user.name) || (account.user && account.user.id) || '') : '点击右侧登录用友账号'),
          account && account.user && account.user.exp
            ? h('span', { className: 'yy-hint' }, '到期 ' + new Date(account.user.exp * 1000).toLocaleString())
            : null,
          h('span', { className: 'yy-spacer' }),
          h(Btn, {
            onClick: () => run('login', async () => { await api('/api/login', { method: 'POST' }); setNotice('已打开用友登录页，完成后点「刷新状态」。') }),
            variant: 'primary',
          }, signedIn ? '重新登录' : '登录'),
          h(Btn, { onClick: loadAccount, variant: 'quiet', icon: 'refresh' }, '刷新状态'),
        ),
      )

      const accountTab = h('div', { className: 'yy-stack' },
        accountCard,
        h(BillingPanel),
      )

      const globalView = h('div', { className: 'yy-stack' },
        h(Card, {
          title: '连接',
          icon: 'globe',
          desc: '插件与本地网关的默认连接参数，对全部工作区生效。',
        },
          h(Field, { label: '平台地址', hint: '默认 https://aiimpl.yonyoucloud.com；私有化部署时修改。' },
            h('input', { value: form.platformBaseUrl, onChange: (event) => setForm({ ...form, platformBaseUrl: event.target.value }), className: 'yy-input', spellCheck: false })),
          h(Field, { label: '本地网关端口', hint: '面板自动发现实际端口；默认 8735，被占用时自动顺延，也可在插件配置里用 port 指定。' },
            h('input', { value: String(form.port), readOnly: true, className: 'yy-input' })),
          h('label', { className: 'yy-inline' },
            h('input', { type: 'checkbox', checked: form.autoLogin, onChange: (event) => setForm({ ...form, autoLogin: event.target.checked }), className: 'yy-check' }),
            h('span', { className: 'yy-text' }, '启动时自动打开浏览器登录（默认关闭；建议手动点「登录」）'),
          ),
        ),
        h(Card, {
          title: '模型上下文长度',
          icon: 'sliders',
          desc: '按模型单独设定插件向 Harness 声明的上下文窗口上限，对全部工作区生效；默认 256K（256000 tokens，与上下文监控显示一致），可在该模型的真实上限内上调。',
          footer: h(Btn, { onClick: saveSettings, disabled: busy === 'settings', busy: busy === 'settings', variant: 'primary' }, busy === 'settings' ? '保存中…' : '保存全局配置'),
        },
          h('div', { className: 'yy-field' },
            (models.length ? models : KNOWN_MODELS).map((item) => {
              const modelId = item.id
              const tiers = tiersForModel(modelId)
              const stored = Number(form.contextWindows[modelId])
              // Untouched models declare the 256K default; a model whose real
              // window is smaller keeps its largest listed tier.
              const fallback = tiers.includes(DEFAULT_CONTEXT_WINDOW) ? DEFAULT_CONTEXT_WINDOW : tiers[tiers.length - 1]
              const selected = tiers.includes(stored) ? String(stored) : String(fallback)
              return h('div', { key: modelId, className: 'yy-inline', style: { gap: '10px' } },
                h('span', { className: 'yy-text', style: { flex: 'none', width: 164 } }, item.name || modelId),
                h(Segmented, {
                  items: tiers.map((tier) => ({ key: String(tier), label: tierLabel(tier) })),
                  value: selected,
                  onChange: (key) => setForm({ ...form, contextWindows: { ...form.contextWindows, [modelId]: Number(key) } }),
                  label: (item.name || modelId) + ' 上下文窗口档位',
                }),
              )
            })),
        ),
        h(Card, {
          title: '知识库默认值',
          icon: 'book',
          desc: '启动时同步与未绑定工作区的兜底知识库。',
          footer: h(Btn, { onClick: saveSettings, disabled: busy === 'settings', busy: busy === 'settings', variant: 'primary' }, busy === 'settings' ? '保存中…' : '保存全局配置'),
        },
          h('label', { className: 'yy-inline' },
            h('input', { type: 'checkbox', checked: form.autoSync, onChange: (event) => setForm({ ...form, autoSync: event.target.checked }), className: 'yy-check' }),
            h('span', { className: 'yy-text' }, '启动时同步下方配置的知识库'),
          ),
          h(Field, { label: '全局知识库（可选）', hint: '按 id 或名称，逗号分隔；仅用于启动同步与未绑定工作区的兜底。' },
            h('input', { value: form.bases, onChange: (event) => setForm({ ...form, bases: event.target.value }), className: 'yy-input', spellCheck: false })),
        ),
      )

      const tabContent = view === 'workspace'
        ? tab === 'knowledge' ? knowledgeTab
          : tab === 'skills'
            ? h(SkillsEditor, { workspace, signedIn, onOpenAccount: () => setTab('account'), detail: skillDetail, setDetail: setSkillDetail, toast, setToast })
            : tab === 'memory' ? memoryTab
              : tab === 'openapi' ? openapiTab
                : tab === 'account' ? accountTab
                  : otherTab
        : globalView

      const compact = useCompact()
      const toastNode = toast
        ? h('div', { className: compact ? 'yy-toast yy-toast--bar' : 'yy-toast', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'yy-toast__icon' }, h(Icon, { name: 'check', size: 14 })),
          h('div', { className: 'yy-toast__text' }, toast),
          h('button', { type: 'button', className: 'yy-toast__close', 'aria-label': '关闭', onClick: () => setToast('') },
            h(Icon, { name: 'close', size: 12 })))
        : null

      return h('div', { className: 'yy-root' },
        h(Styles),
        h('div', { className: 'yy-header' }, header, tabs, compact ? toastNode : null),
        h('div', { className: 'yy-scroll' + (activeTab === 'skills' ? ' yy-scroll--locked' : ''), ref: scrollRef },
          h('main', { className: cx('yy-page', skillDetail ? 'yy-page--skills-detail' : null, activeTab === 'skills' ? 'yy-page--skills' : null) },
            h(ErrorBanner, { message: error, onDismiss: () => setError('') }),
            h(NoticeBanner, { message: notice, onDismiss: () => setNotice('') }),
            h('div', { className: cx('yy-tab-layout', skillDetail ? 'yy-tab-layout--aside' : null) },
              h('div', {
                key: activeTab,
                role: 'tabpanel',
                id: 'yy-settings-panel-' + activeTab,
                'aria-labelledby': 'yy-settings-tab-' + activeTab,
                className: 'yy-enter',
                style: { display: 'flex', flexDirection: 'column', gap: 16 },
              }, tabContent),
              h(SkillDetailAside, { detail: skillDetail, onClose: () => setSkillDetail(null) }),
            ),
          ),
          compact ? null : toastNode,
        ),
      )
    }

    /* --------------------------- session conversation view --------------------- */

    function ConversationView(props) {
      const sessionId = props && props.sessionId
      const [workspace, setWorkspace] = React.useState(null)
      const [state, setState] = React.useState(null)
      const [options, setOptions] = React.useState([])
      const [selected, setSelected] = React.useState(() => new Set())
      const [account, setAccount] = React.useState(null)
      const [filter, setFilter] = React.useState('all')
      const [tab, setTab] = React.useState('account')
      // Skill detail popup state: owned here so the popup renders at page level,
      // outside the skills-list card (see SkillDetailAside).
      const [skillDetail, setSkillDetail] = React.useState(null)
      // Leaving the 技能 tab dismisses the popup: it belongs to that tab.
      React.useEffect(() => {
        if (tab !== 'skills') setSkillDetail(null)
      }, [tab])
      const [projectMemory, setProjectMemory] = React.useState('')
      // See Page: a failed /api/memory read must not let the empty textarea
      // overwrite the file on disk; bind only after the options actually loaded.
      const projectMemoryLoaded = React.useRef(false)
      const [knowledgeLoaded, setKnowledgeLoaded] = React.useState(false)
      const [openapiStatus, setOpenapiStatus] = React.useState(null)
      const [openapiForm, setOpenapiForm] = React.useState({ baseUrl: '', appKey: '', appSecret: '', tenantId: '' })
      const [openapiNote, setOpenapiNote] = React.useState('')
      const [importOpen, setImportOpen] = React.useState(false)
      const [importFile, setImportFile] = React.useState(null)
      const [importPath, setImportPath] = React.useState('')
      const [importOverwrite, setImportOverwrite] = React.useState(false)
      const [importNotice, setImportNotice] = React.useState('')
      const [polishing, setPolishing] = React.useState(null)
      const [models, setModels] = React.useState([])
      const [polishModel, setPolishModel] = React.useState(readPolishModel)
      const scrollRef = React.useRef(null)
      useWheelFallback(scrollRef)
      const compact = useCompact()
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      // Save confirmations: a toast at the tab page's top-right corner,
      // mounted by this shell outside the skills card.
      const [toast, setToast] = React.useState('')
      React.useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(() => setToast(''), 4200)
        return () => clearTimeout(timer)
      }, [toast])
      const [busy, setBusy] = React.useState('')

      const refresh = async (key) => {
        setBusy(key || 'load'); setError(''); setNotice('')
        try {
          const [workspaces, me] = await Promise.all([apiWorkspaces(), api('/api/account')])
          setAccount(me)
          const found = (workspaces.workspaces || []).find((entry) => Array.isArray(entry.sessionIds) && entry.sessionIds.includes(sessionId)) || null
          setWorkspace(found)
          if (!found) { setState(null); setOptions([]); setKnowledgeLoaded(false); return }
          const [info, knowledge] = await Promise.all([
            api('/api/workspace?path=' + encodeURIComponent(found.path)),
            api('/api/knowledge/options?workspace=' + encodeURIComponent(found.path)),
          ])
          setState(info)
          setOptions(knowledge.options || [])
          setKnowledgeLoaded(true)
          setSelected(new Set((knowledge.options || []).filter((option) => option.bound).map((option) => option.id)))
        } catch (cause) { setKnowledgeLoaded(false); setError(cause.message) } finally { setBusy('') }
      }

      const pickImportFile = (event) => readZipFile(event, setImportFile, setImportNotice)

      const importPack = async () => {
        if (!workspace) return
        setBusy('import'); setError(''); setNotice('')
        try {
          if (!importFile && !importPath.trim()) throw new Error('请选择 ZIP 文件或填写本地路径')
          const payload = importFile ? { dataBase64: importFile.dataBase64 } : { path: importPath.trim() }
          payload.overwrite = importOverwrite
          const result = await api('/api/knowledge/import-local', { method: 'POST', body: JSON.stringify(payload) })
          setImportOpen(false); setImportFile(null); setImportPath('')
          await refresh()
          setImportNotice('已导入「' + result.name + '」r' + result.revision + (result.warnings && result.warnings.length ? '；' + result.warnings.join('；') : ''))
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const removeLocalOption = async (option) => {
        if (!window.confirm('删除本地知识库「' + option.name + '」？会解除所有工作区绑定。')) return
        setBusy('remove'); setError(''); setNotice('')
        try {
          await api('/api/knowledge/local/remove', { method: 'POST', body: JSON.stringify({ id: option.id, revision: option.revision }) })
          await refresh()
          setNotice('已删除本地知识库「' + option.name + '」')
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const saveOpenapi = async () => {
        if (!workspace) return
        setBusy('openapi'); setError(''); setNotice('')
        try {
          const result = await api('/api/openapi', { method: 'POST', body: JSON.stringify({ ...openapiForm, workspace: workspace.path }) })
          setOpenapiStatus(result.status)
          setOpenapiForm((previous) => ({ ...previous, appSecret: '' }))
          setOpenapiNote('已保存（仅当前工作区），接入文件已更新')
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const testOpenapi = async () => {
        if (!workspace) return
        setBusy('openapi-test'); setError(''); setNotice('')
        try {
          const result = await api('/api/openapi/test', { method: 'POST', body: JSON.stringify({ workspace: workspace.path }) })
          if (result.status) setOpenapiStatus(result.status)
          setOpenapiNote('连接成功，appKey/appSecret 校验通过')
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const syncOpenapi = async () => {
        if (!workspace) return
        setBusy('openapi-sync'); setError(''); setNotice('')
        try {
          const result = await api('/api/openapi/sync', { method: 'POST', body: JSON.stringify({ workspace: workspace.path }) })
          if (result.status) setOpenapiStatus(result.status)
          setOpenapiNote('已同步 ' + (result.written || 0) + ' 个技能 .env；接入文件：' + ((result.status && result.status.envFile) || '未生成'))
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      const resetOpenapi = async () => {
        if (!workspace) return
        if (!window.confirm('清除当前工作区的 OpenAPI 凭证？')) return
        setBusy('openapi-reset'); setError(''); setNotice('')
        try {
          const result = await api('/api/openapi', { method: 'POST', body: JSON.stringify({ reset: true, workspace: workspace.path }) })
          setOpenapiStatus(result.status)
          setOpenapiForm({ baseUrl: '', appKey: '', appSecret: '', tenantId: '' })
          setOpenapiNote('已清除当前工作区配置与接入文件')
        } catch (cause) { setError(cause.message) } finally { setBusy('') }
      }

      React.useEffect(() => {
        refresh()
        api('/api/models').then((data) => setModels(data.models || [])).catch(() => {})
        /* eslint-disable-next-line react-hooks/exhaustive-deps */
      }, [sessionId])

      const choosePolishModel = (value) => { setPolishModel(value); writePolishModel(value) }

      React.useEffect(() => {
        if (!workspace) { setProjectMemory(''); projectMemoryLoaded.current = false; return }
        projectMemoryLoaded.current = false
        api('/api/memory?workspace=' + encodeURIComponent(workspace.path))
          .then((data) => { projectMemoryLoaded.current = true; setProjectMemory(data.project || '') })
          .catch(() => setProjectMemory(''))
        api('/api/openapi?workspace=' + encodeURIComponent(workspace.path))
          .then((data) => {
            setOpenapiStatus(data)
            setOpenapiForm({ baseUrl: data.baseUrl || '', appKey: data.appKey || '', appSecret: '', tenantId: data.tenantId || '' })
          })
          .catch(() => setOpenapiStatus(null))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [workspace && workspace.path])

      const toggle = (id) => setSelected((previous) => toggleSelected(previous, id))

      const save = async () => {
        if (!workspace) return
        if (!knowledgeLoaded) { setError('知识库选项尚未加载'); return }
        setBusy('save'); setError(''); setNotice('')
        try {
          const result = await api('/api/knowledge/bind', { method: 'POST', body: JSON.stringify({ workspace: workspace.path, bases: [...selected], sync: true }) })
          const parts = ['已保存 ' + (result.bases.length || 0) + ' 个知识库']
          if (result.synced && result.synced.length) parts.push('新同步 ' + result.synced.length)
          if (result.cached && result.cached.length) parts.push('已缓存 ' + result.cached.length)
          if (result.errors && result.errors.length) parts.push('失败 ' + result.errors.length)
          setNotice(parts.join('，'))
          await refresh()
        } catch (cause) { setError(cause.message); setBusy('') }
      }

      const toggleEnabled = async () => {
        if (!workspace) return
        try {
          await api('/api/workspace', { method: 'POST', body: JSON.stringify({ path: workspace.path, enabled: !(state && state.enabled !== false) }) })
          await refresh()
        } catch (cause) { setError(cause.message) }
      }

      const saveProjectMemory = async () => {
        if (!workspace) return
        if (!projectMemoryLoaded.current) { console.error('[yonyou] project memory not loaded; skip save'); return }
        setBusy('mem'); setError(''); setNotice('')
        try {
          await api('/api/memory', { method: 'POST', body: JSON.stringify({ scope: 'project', workspace: workspace.path, content: projectMemory }) })
          setNotice('项目记忆已保存')
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy('')
        }
      }

      const polishProject = async () => {
        if (!projectMemory.trim()) { setError('先写点内容再修饰'); return }
        setPolishing('project'); setError(''); setNotice('')
        try {
          const result = await api('/api/memory/polish', { method: 'POST', body: JSON.stringify({ content: projectMemory, model: polishModel || undefined }) })
          setProjectMemory(result.content || '')
          setNotice('已用 ' + (result.model || '模型') + ' 修饰，确认后点保存')
        } catch (cause) {
          setError(cause.message)
        } finally {
          setPolishing(null)
        }
      }

      const unbind = async () => {
        if (!workspace) return
        setBusy('unbind')
        try { await api('/api/knowledge/bind', { method: 'POST', body: JSON.stringify({ workspace: workspace.path, bases: [], sync: false }) }); await refresh() }
        catch (cause) { setError(cause.message); setBusy('') }
      }

      const login = async () => {
        try { await api('/api/login', { method: 'POST' }); setNotice('已打开用友登录页，完成后点「刷新」。') }
        catch (cause) { setError(cause.message) }
      }

      if (!workspace) {
        return h('div', { className: 'yy-root yy-root--convview', 'data-conversation-composer-overlay': '' },
          h(Styles),
          h('div', { className: 'yy-header' },
            h('header', { className: 'yy-appbar' },
              h('div', { className: 'yy-brand' },
                h('span', { className: 'yy-brand__mark' }, h(Mark, { size: 20 })),
                h('div', { className: 'yy-brand__text' },
                  h('span', { className: 'yy-brand__title' }, '用友交付'),
                  h('span', { className: 'yy-brand__sub' }, '会话视图'),
                ),
              ),
              h('div', { className: 'yy-actions' },
                h(Btn, { size: 'sm', variant: 'quiet', icon: 'refresh', onClick: () => refresh(), busy: Boolean(busy) }, '刷新'),
              ),
            ),
          ),
          h('div', { className: 'yy-scroll', ref: scrollRef },
            h('main', { className: 'yy-page', style: { paddingTop: 16 } },
              h(ErrorBanner, { message: error, onRetry: () => refresh() }),
              busy
                ? h('div', { className: 'yy-inline', style: { padding: '20px 0' } }, h(Spinner), h('span', { className: 'yy-hint' }, '读取工作区…'))
                : h(EmptyState, {
                    icon: 'folder',
                    title: '未找到该会话对应的工作区。',
                    desc: '在工作区里打开一次该目录下的会话后，这里会显示对应的用友交付面板。',
                    action: h(Btn, { onClick: () => refresh() }, '重新读取'),
                  }),
            ),
          ),
        )
      }

      const binding = state && state.binding
      const enabled = state ? state.enabled !== false : true
      const current = state ? state.current !== false : false
      const signedIn = account && account.signedIn
      const basesLabel = makeBasesLabel(options, binding)
      const counts = options.reduce((acc, option) => {
        acc.all += 1
        if ((option.scope || 'OTHER') === 'SYSTEM') acc.system += 1
        else if ((option.scope || 'OTHER') === 'USER') acc.user += 1
        else acc.other += 1
        return acc
      }, { all: 0, system: 0, user: 0, other: 0 })
      const filterItems = [{ key: 'all', label: '全部 ' + counts.all }]
      if (counts.system) filterItems.push({ key: 'SYSTEM', label: '平台 ' + counts.system })
      if (counts.user) filterItems.push({ key: 'USER', label: '个人 ' + counts.user })
      if (counts.other) filterItems.push({ key: 'OTHER', label: '其它 ' + counts.other })
      const visible = options.filter((option) => filter === 'all' || (option.scope || 'OTHER') === filter)

      const panelWorkspace = h(Panel, {
        title: '工作区',
        count: workspace.title,
        right: h(Switch, { on: enabled, onClick: toggleEnabled, title: '启用或禁用当前工作区' }),
      },
        h(Row, { label: '路径' }, h('span', { className: 'yy-mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: workspace.path }, workspace.path)),
        h(Row, { label: '已绑定' }, h('span', { className: 'yy-hint', style: { color: 'var(--yy-text)' } }, basesLabel(binding && binding.bases))),
      )

      const panelSync = h(Panel, {
        title: '同步',
        right: smallBtn('解除绑定', unbind, { danger: true, disabled: Boolean(busy) || !binding || !binding.bases.length }),
      },
        h(Row, { label: '状态' },
          h('span', { className: 'yy-inline' },
            h(Chip, {
              tone: binding ? (current ? 'ok' : 'warn') : 'idle',
              dot: true,
              title: binding ? (current ? '本地缓存与当前绑定一致' : '绑定在最近一次同步后有变化，建议重新同步') : '当前工作区尚未绑定知识库',
            }, binding ? (current ? '已同步' : '待同步') : '未绑定'),
          )),
        h(Row, { label: '已绑定' }, h('span', { className: 'yy-hint', style: { color: 'var(--yy-text)' } }, basesLabel(binding && binding.bases))),
        h(Row, { label: '缓存' }, h('span', { className: 'yy-mono' }, '~/.dsh/yonyou/knowledge/packs/')),
      )

      const panelKnowledge = h(Panel, {
        title: '知识库',
        count: '已绑定 ' + (binding && binding.bases.length ? binding.bases.length : 0),
        right: [
          smallBtn(busy === 'save' ? '保存中…' : '保存', save, { primary: true, disabled: Boolean(busy) || !enabled || !knowledgeLoaded }),
          smallBtn('重新同步', save, { disabled: Boolean(busy) || !binding || !binding.bases.length || !enabled || !knowledgeLoaded }),
        ],
      },
        h('div', { className: 'yy-toolbar' },
          pills(filterItems, filter, setFilter),
          h(Btn, { size: 'sm', variant: 'quiet', onClick: () => { setImportOpen(!importOpen); setImportNotice('') }, disabled: Boolean(busy) }, importOpen ? '收起导入' : '导入本地包'),
          h('span', { className: 'yy-spacer' }),
          h('span', { className: 'yy-hint' }, busy ? '加载中…' : '勾选后点「保存」立即生效'),
        ),
        importOpen
          ? h('div', { className: 'yy-import', style: { margin: '0 12px 10px' } },
              h('div', { className: 'yy-inline' },
                h('input', { type: 'file', accept: '.zip', onChange: pickImportFile, style: { fontSize: 12, flex: 'none', maxWidth: 190 } }),
                h('input', { value: importPath, onChange: (event) => setImportPath(event.target.value), placeholder: '或填写本地 ZIP 路径', className: 'yy-input', style: { flex: '1 1 160px' }, spellCheck: false }),
              ),
              h('label', { className: 'yy-inline', style: { fontSize: 12, color: 'var(--yy-text-3)' } },
                h('input', { type: 'checkbox', checked: importOverwrite, onChange: (event) => setImportOverwrite(event.target.checked), className: 'yy-check' }),
                '覆盖已存在同版本'),
              h('div', { className: 'yy-inline' },
                h(Btn, { size: 'sm', onClick: importPack, disabled: busy === 'import', busy: busy === 'import', variant: 'primary' }, busy === 'import' ? '导入中…' : '开始导入'),
                h(Btn, { size: 'sm', onClick: () => setImportOpen(false) }, '取消'),
                importNotice ? h('span', { className: 'yy-hint' }, importNotice) : null,
              ),
            )
          : null,
        visible.length === 0
          ? h(EmptyState, { icon: 'book', title: '没有可选知识库。', desc: '请确认账号已登录且具备知识库权限。' })
          : h('div', { className: 'yy-list' }, visible.map((option) => h('label', {
              key: option.id,
              className: 'yy-listrow yy-listrow--link',
              style: {
                alignItems: 'flex-start',
                cursor: enabled && option.revisionId ? 'pointer' : 'not-allowed',
                opacity: enabled && option.revisionId ? 1 : 0.55,
                background: selected.has(option.id) ? 'color-mix(in srgb, var(--yy-text) 3.5%, transparent)' : undefined,
              },
            },
              h('input', {
                type: 'checkbox',
                checked: selected.has(option.id),
                disabled: !option.revisionId || !enabled,
                onChange: () => toggle(option.id),
                className: 'yy-check',
              }),
              h('span', { className: 'yy-listrow__main' },
                h('span', { className: 'yy-listrow__title' },
                  option.name,
                  h(Chip, { tone: 'idle' }, '#' + option.id),
                  option.synced ? h(Chip, { tone: 'ok' }, '已同步') : null,
                  option.bound ? h(Chip, { tone: 'accent' }, '已绑定') : null,
                ),
                h('span', { className: 'yy-listrow__meta' },
                  [option.description || '', option.bytes ? (option.bytes / 1024).toFixed(0) + ' KB' : ''].filter(Boolean).join(' · ')),
              ),
              option.local
                ? h('div', { className: 'yy-inline', style: { flex: 'none' } },
                    h(Chip, { tone: 'strong' }, '本地'),
                    h(Btn, {
                      size: 'sm',
                      variant: 'quiet',
                      onClick: (event) => { event.preventDefault(); event.stopPropagation(); removeLocalOption(option) },
                    }, '删除'))
                : null,
            ))),
      )

      const panelOpenapi = h(Panel, {
        title: 'BIP OpenAPI',
        count: openapiStatus && openapiStatus.configured ? '已配置' : '未配置',
      },
        h(Row, { label: '环境' }, h('span', { className: 'yy-mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: (openapiStatus && openapiStatus.baseUrl) || '' }, (openapiStatus && openapiStatus.baseUrl) || '—')),
        h(Row, { label: '技能接入' }, h('span', { className: 'yy-hint', title: '技能与 agent 通过该文件或 yonyou_openapi_credentials 工具读取，无需自行获取 token' },
          (openapiStatus && openapiStatus.configured) ? '.dsh/yonyou/openapi.env（保存时自动写入）' : '配置后自动生成 .dsh/yonyou/openapi.env')),
        h(Row, { label: '配置' }, h('span', { className: 'yy-hint' }, '在「用友交付 → 集成」按工作区填写')),
      )

      const panelOpenapiEdit = h(Panel, {
        title: 'OpenAPI 集成',
        count: '当前工作区',
        right: [
          smallBtn(busy === 'openapi' ? '保存中…' : '保存', saveOpenapi, { primary: true, disabled: Boolean(busy) || !workspace }),
          smallBtn(busy === 'openapi-test' ? '测试中…' : '测试连通性', testOpenapi, { disabled: Boolean(busy) || !workspace }),
        ],
      },
        h('div', { className: 'yy-stack', style: { padding: '10px 12px' } },
          h('p', { className: 'yy-hint' },
            '技能统一从工作区接入文件读取地址/appKey/appSecret（YONYOU_OPENAPI_*），无需自行获取 token。',
            openapiStatus && openapiStatus.configured && openapiStatus.envFile ? ' 当前：' + openapiStatus.envFile : ''),
          h(Field, { label: 'base_url' },
            h('input', { value: openapiForm.baseUrl, onChange: (event) => setOpenapiForm({ ...openapiForm, baseUrl: event.target.value }), className: 'yy-input', spellCheck: false, placeholder: 'https://your-domain.yonyoucloud.com' })),
          h(Field, { label: 'app_key' },
            h('input', { value: openapiForm.appKey, onChange: (event) => setOpenapiForm({ ...openapiForm, appKey: event.target.value }), className: 'yy-input', spellCheck: false })),
          h(Field, { label: openapiStatus && openapiStatus.appSecretSet ? 'app_secret（已保存，留空保持不变）' : 'app_secret' },
            h('input', { type: 'password', value: openapiForm.appSecret, onChange: (event) => setOpenapiForm({ ...openapiForm, appSecret: event.target.value }), className: 'yy-input', spellCheck: false })),
          h(Field, { label: 'tenant_id（可选）' },
            h('input', { value: openapiForm.tenantId, onChange: (event) => setOpenapiForm({ ...openapiForm, tenantId: event.target.value }), className: 'yy-input', spellCheck: false })),
          h('div', { className: 'yy-inline' },
            h(Btn, { size: 'sm', onClick: syncOpenapi, disabled: busy === 'openapi-sync' || !(openapiStatus && openapiStatus.configured), busy: busy === 'openapi-sync' }, busy === 'openapi-sync' ? '同步中…' : '同步到技能 .env（兼容）'),
            h(Btn, { size: 'sm', variant: 'danger', onClick: resetOpenapi, disabled: busy === 'openapi-reset' }, '清除配置'),
            openapiStatus ? h(Chip, { tone: openapiStatus.configured ? 'ok' : 'idle', dot: true }, openapiStatus.configured ? '已配置' : '未配置') : null,
          ),
          openapiNote ? h('p', { className: 'yy-hint' }, openapiNote) : null,
        ),
      )

      const panelAccount = h(Panel, {
        title: '账号',
        right: [
          smallBtn(signedIn ? '重新登录' : '登录', login),
          smallBtn('刷新', () => refresh(), { disabled: Boolean(busy) }),
        ],
      },
        h(Row, { label: '用户' }, h('span', null, signedIn ? ((account.user && account.user.name) || (account.user && account.user.id) || '—') : '—')),
        h(Row, { label: '到期' }, h('span', { className: 'yy-hint' }, account && account.user && account.user.exp ? new Date(account.user.exp * 1000).toLocaleString() : '—')),
      )

      const panelMemory = h(Panel, {
        title: '项目记忆',
        count: '当前工作区',
        right: [
          h(ModelPicker, { models, value: polishModel, onChange: choosePolishModel, disabled: polishing === 'project' }),
          h(PolishButton, { onClick: polishProject, busy: polishing === 'project', disabled: Boolean(polishing) || busy === 'mem' }),
          smallBtn(busy === 'mem' ? '保存中…' : '保存', saveProjectMemory, { primary: true, disabled: Boolean(busy) || Boolean(polishing) }),
        ],
      },
        h('div', { className: 'yy-stack', style: { padding: '10px 12px' } },
          h('textarea', {
            value: projectMemory,
            onChange: (event) => setProjectMemory(event.target.value),
            rows: 10,
            placeholder: '记录当前工作区的接口约定、常用命名、注意事项…',
            className: 'yy-textarea',
            style: { minHeight: 180 },
          }),
          h('p', { className: 'yy-hint' }, '文件：<工作区>/.dsh/yonyou/MEMORY.md · 会注入模型（最多 500 字）'),
        ),
      )

      const tabItems = [
        { key: 'account', label: '账号', icon: 'user' },
        { key: 'skills', label: '技能', icon: 'spark' },
        { key: 'knowledge', label: '知识库', icon: 'book' },
        { key: 'memory', label: '记忆', icon: 'layers' },
        { key: 'openapi', label: '集成', icon: 'plug' },
        { key: 'other', label: '其他', icon: 'sliders' },
      ]

      const content = tab === 'skills'
        ? h(Panel, { title: '技能', count: '按工作区安装' }, h(SkillsEditor, { workspace: workspace.path, signedIn, onOpenAccount: () => setTab('account'), embedded: true, detail: skillDetail, setDetail: setSkillDetail, toast, setToast }))
        : tab === 'knowledge'
          ? panelKnowledge
          : tab === 'openapi'
            ? panelOpenapiEdit
            : tab === 'other'
              ? h('div', { className: 'yy-stack' }, panelWorkspace, panelSync, panelOpenapi)
              : tab === 'account'
                ? h('div', { className: 'yy-stack' }, panelAccount, h(BillingPanel))
                : panelMemory

      const toastNode = toast
        ? h('div', { className: compact ? 'yy-toast yy-toast--bar' : 'yy-toast', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'yy-toast__icon' }, h(Icon, { name: 'check', size: 14 })),
          h('div', { className: 'yy-toast__text' }, toast),
          h('button', { type: 'button', className: 'yy-toast__close', 'aria-label': '关闭', onClick: () => setToast('') },
            h(Icon, { name: 'close', size: 12 })))
        : null

      return h('div', { className: 'yy-root yy-root--convview', 'data-conversation-composer-overlay': '' },
        h(Styles),
        h('div', { className: 'yy-header' },
        h('header', { className: 'yy-appbar' },
          h('div', { className: 'yy-brand' },
            h('span', { className: 'yy-brand__mark' }, h(Mark, { size: 20 })),
            h('div', { className: 'yy-brand__text' },
              h('span', { className: 'yy-brand__title' }, workspace.title || '用友交付'),
              h('span', { className: 'yy-brand__sub', title: workspace.path }, workspace.path),
            ),
          ),
          h('div', { className: 'yy-context' },
            current ? null : h(Chip, {
              tone: 'warn',
              dot: true,
              onClick: () => setTab('knowledge'),
              title: '知识库本地缓存与当前绑定不一致，点击前往知识库重新同步',
            }, '待同步'),
            h(Chip, { tone: signedIn ? 'ok' : 'idle', dot: true }, signedIn ? '已登录' : '未登录'),
          ),
          h('div', { className: 'yy-actions' },
            h(Btn, { size: 'sm', variant: 'quiet', icon: 'refresh', onClick: () => refresh(), busy: Boolean(busy) }, '刷新'),
          ),
        ),
        h('nav', { className: 'yy-tabsbar' },
          h(Tabs, { items: tabItems, value: tab, onChange: setTab, ariaLabel: '用友交付会话视图页签', idPrefix: 'yy-chat' }),
        ),
        compact ? toastNode : null,
        ),
        h('div', { className: 'yy-scroll' + (tab === 'skills' ? ' yy-scroll--locked' : ''), ref: scrollRef },
          h('main', { className: cx('yy-page', skillDetail ? 'yy-page--skills-detail' : null, tab === 'skills' ? 'yy-page--skills' : null), style: { paddingBottom: 24, paddingTop: 12, gap: 12 } },
            h(ErrorBanner, { message: error, onRetry: () => refresh(), onDismiss: () => setError('') }),
            h(NoticeBanner, { message: notice, onDismiss: () => setNotice('') }),
            h('div', { className: cx('yy-tab-layout', skillDetail ? 'yy-tab-layout--aside' : null) },
              h('div', {
                key: tab,
                role: 'tabpanel',
                id: 'yy-chat-panel-' + tab,
                'aria-labelledby': 'yy-chat-tab-' + tab,
                className: 'yy-enter',
                style: { display: 'flex', flexDirection: 'column', gap: 12 },
              }, content),
              h(SkillDetailAside, { detail: skillDetail, onClose: () => setSkillDetail(null) }),
            ),
          ),
          compact ? null : toastNode,
        ),
      )
    }

    return {
      inject: ['slots', 'layout', 'uiWorkspace'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          // The host hands each sidebar row the size it reserves for the glyph;
          // honour it so the mark fills the same box as every other plugin icon
          // instead of leaving a wider gap before the label.
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => '用友交付' },
            function SidebarMark(props) {
              return h(Mark, { size: props && typeof props.size === 'number' ? props.size : 18 })
            },
          ),
        )
        // Register through inject so the entry binds to the main slot owner even
        // when the layout plugin activates later than this bundle.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, function SettingsPage(props) {
            return h(PanelBoundary, null, h(Page, { ...props, ctx }))
          }),
        )

        // Conversation view tab (same strip as 对话 / 轨迹 / 上下文).
        ctx.slots.inject('conversation.view', () =>
          ctx.slots.register(
            { name: 'conversation.view', id: 'yonyou', order: 30, label: () => '用友交付', inject: (sessionId) => ({ sessionId, ctx }) },
            ConversationView,
          ),
        )
      },
    }
  },
})
