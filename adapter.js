/**
 * dsh-yonyou adapter — one harness LLM route (`yonyou`) backed by the local
 * gateway, which in turn signs requests to the Yonyou 智能交付 relay.
 *
 * Implements the @deepseek-ai/dsh-llm adapter contract:
 *  - providerInfo / providerRetryPolicy
 *  - listModels / resolveModel / prepareCall
 *  - stream(options) yielding StreamChunks (text, reasoning, tool-call, usage, finish)
 *
 * @module dsh-yonyou/adapter
 */

import { contextWindowOf } from './shared.js'

/** Provider wording that identifies an exhausted context window (mirrors dsh-llm). */
const STRUCTURED_CONTEXT_OVERFLOW = /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[_-]exceeded)(?:$|[^a-z0-9])/i
const TOO_LARGE_FOR_CONTEXT = /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i
const EXCEEDS_MODEL_CONTEXT = /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i
function isContextOverflow(detail) {
  const text = String(detail || '')
  return (
    STRUCTURED_CONTEXT_OVERFLOW.test(text) ||
    /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(text) ||
    TOO_LARGE_FOR_CONTEXT.test(text) ||
    /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i.test(text) ||
    EXCEEDS_MODEL_CONTEXT.test(text) ||
    /上下文(?:长度|窗口)|超出.{0,6}上下文|context[_-]?length[_-]?exceeded/i.test(text)
  )
}

/**
 * Turn one relay failure into a concise Chinese sentence. The harness shows this
 * text verbatim under the conversation, so the raw upstream wording (English,
 * nginx HTML, bare timeouts) never reaches the user. The full original is still
 * kept in errors.log by the caller.
 */
export function describeFailure(message, options = {}) {
  const code = options.code
  let text = String(message == null ? '' : message).trim()
  if (text.startsWith('Yonyou relay: ')) text = text.slice('Yonyou relay: '.length).trim()
  if (!text) {
    return code === 'EMPTY_RESPONSE' ? '上游没有返回内容，请稍后重试' : '上游服务未返回错误详情，请稍后重试'
  }
  if (/<html|<!doctype|<body|<title>/i.test(text)) {
    if (/504|gateway time-?out/i.test(text)) return '上游服务响应超时（504），请稍后重试'
    if (/502|bad gateway/i.test(text)) return '上游网关错误（502），请稍后重试'
    if (/503|service unavailable/i.test(text)) return '上游服务暂时不可用（503），请稍后重试'
    return '上游服务返回了异常页面，请稍后重试'
  }
  const handshake = /handshake timed out after\s+(\d+)ms/i.exec(text)
  if (handshake) {
    const seconds = Math.max(1, Math.round(Number(handshake[1]) / 1000))
    return '上游连接超时（约 ' + seconds + ' 秒），请稍后重试；若反复出现，请重新登录后再试'
  }
  const internal = /internal server error(?:\s*\(request_id:\s*([^)]+)\))?/i.exec(text)
  if (internal) {
    return '上游服务内部错误' + (internal[1] ? '（请求编号 ' + internal[1] + '）' : '') + '，请稍后重试'
  }
  if (/not signed in|session expired|unauthori[sz]ed|YONYOU_NOT_SIGNED_IN|HTTP\s*401/i.test(text)) {
    return '登录状态已过期，请重新登录后再试'
  }
  if (/too many requests|rate limit|HTTP\s*429/i.test(text)) return '请求过于频繁，请稍后重试'
  if (/request timeout|timed out|timeout/i.test(text)) return '请求超时，请稍后重试'
  if (/fetch failed|ECONNREFUSED|socket hang up|ENOTFOUND|EAI_AGAIN|network error/i.test(text)) {
    return '本地网关连接失败，请重启 DeepSeek Harness 后重试'
  }
  if (/empty stream/i.test(text)) return '上游没有返回内容，请稍后重试'
  if (/context length|context window|too (?:long|large)/i.test(text) && code === 'CONTEXT_WINDOW_EXCEEDED') {
    return '本次对话超出模型上下文长度，请精简内容或开启新对话'
  }
  // Platform wording is already Chinese: keep it, trimmed.
  if (/[\u4e00-\u9fa5]/.test(text)) return text.length > 300 ? text.slice(0, 300) + '…' : text
  if (code === 'YONYOU_GATEWAY') return '本地网关连接失败，请重启 DeepSeek Harness 后重试'
  return '上游服务异常，请稍后重试；若持续出现，请重新登录后再试'
}

const PROVIDER_NAME = '用友智能交付'

/**
 * Reasoning efforts the Yonyou relay accepts (validated server-side; an unknown
 * value is rejected with HTTP 422). The relay passes them to the backing model.
 */
const REASONING_EFFORTS = [
  { id: 'default', name: '默认' },
  { id: 'max', name: 'Max' },
]

/**
 * Catalog shown when the platform catalog cannot be fetched (offline / signed
 * out). Windows come from shared.js rather than the platform's stale 256K; the
 * panel-managed per-model ceilings (`contextWindows`) are applied when the
 * catalog is built.
 */
const STATIC_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
  { id: 'DeepSeek-V4-Pro', name: 'DeepSeek V4 Pro' },
  { id: 'deepseek-v4.1-private', name: 'DeepSeek V4.1 私有安全' },
  { id: 'GLM-5.3', name: 'GLM-5.3' },
]

/**
 * Every Yonyou route declares image input by default: the relay accepts inline
 * images on chat completions (verified end to end — a real image request answers
 * with prompt_tokens_details.image_tokens > 0), and the harness only lets
 * read_image / screenshot tool results reach a route that declares image input.
 * A model that turns out to be text-only goes into TEXT_ONLY_MODELS instead of
 * flipping the default.
 */
const TEXT_ONLY_MODELS = new Set([])

/** Chat-completions `inputModalities` for one model id. */
function inputModalitiesOf(modelId) {
  return TEXT_ONLY_MODELS.has(modelId) ? ['text'] : ['text', 'image']
}

function textOf(message) {
  return (message.content || [])
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/**
 * Durable image references carried by one request, deduplicated by attachment
 * id. The harness intentionally hands adapters references, not bytes: durable
 * history stays free of image payloads and every request re-derives bytes.
 */
function collectImageRefs(messages) {
  const refs = new Map()
  for (const message of messages) {
    for (const block of message.content || []) {
      if (!block || block.type !== 'image' || block.offloaded === true) continue
      if (block.attachment && typeof block.attachment.attachmentId === 'string') {
        refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }
  return [...refs.values()]
}

/**
 * Image blocks as OpenAI `image_url` parts. Inline bytes win when an engine
 * already supplied them; otherwise the request-image map resolved from the
 * attachment store provides the normalized base64 payload.
 */
function imagePartsOf(message, requestImages) {
  const parts = []
  for (const block of message.content || []) {
    if (!block || block.type !== 'image' || block.offloaded === true) continue
    let data
    let mimeType
    if (typeof block.data === 'string' && block.data.length > 0) {
      data = block.data
      mimeType = block.mimeType
    } else if (requestImages !== undefined && block.attachment) {
      const version = requestImages.get(block.attachment.attachmentId)
      if (version && version.data) {
        data = Buffer.from(version.data).toString('base64')
        mimeType = version.mediaType
      }
    }
    if (typeof data === 'string' && data.length > 0) {
      parts.push({ type: 'image_url', image_url: { url: `data:${mimeType || 'image/png'};base64,${data}` } })
    }
  }
  return parts
}

/** Convert harness messages to OpenAI chat-completions messages. */
export function toChatMessages(options, requestImages) {
  const system = []
  if (options.system) system.push(options.system)
  let messages = options.messages || []
  let index = 0
  while (index < messages.length && messages[index].role === 'system') {
    system.push(textOf(messages[index]))
    index += 1
  }
  const out = []
  if (system.length > 0) out.push({ role: 'system', content: system.filter(Boolean).join('\n\n') })
  // Chat-completions has no image slot on tool messages, so tool images travel
  // on a synthetic user turn. That user turn must not sit *between* two tool
  // replies: chat-completions requires every `tool_call_id` answer to follow
  // the assistant `tool_calls` message immediately, and an interleaved `user`
  // message makes the relay reject the whole history with HTTP 400
  // ("An assistant message with 'tool_calls' must be followed by tool
  // messages..."). Collect the images across a whole run of tool messages and
  // replay them in one user turn after the run instead.
  let toolImages = []
  const flushToolImages = () => {
    if (toolImages.length === 0) return
    out.push({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, ...toolImages] })
    toolImages = []
  }
  for (const message of messages.slice(index)) {
    if (message.role !== 'tool') flushToolImages()
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message)
      if (text) out.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: textOf(message) || '(no output)' })
      // Deferred until the tool run ends (see flushToolImages above).
      for (const part of imagePartsOf(message, requestImages)) toolImages.push(part)
      continue
    }
    if (message.role === 'assistant') {
      const text = textOf(message)
      const calls = (message.content || []).filter((block) => block && block.type === 'tool-call')
      const entry = { role: 'assistant', content: text || null }
      // Thinking-mode models require the previous reasoning to be replayed on
      // assistant turns (including tool-call turns), otherwise the API answers
      // "The reasoning_content in the thinking mode must be passed back".
      const reasoning = (message.content || [])
        .filter((block) => block && block.type === 'reasoning' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
      if (reasoning) entry.reasoning_content = reasoning
      if (calls.length > 0) {
        entry.tool_calls = calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          },
        }))
      }
      if (entry.content !== null || entry.tool_calls) out.push(entry)
      continue
    }
    const images = imagePartsOf(message, requestImages)
    if (images.length > 0) {
      out.push({
        role: 'user',
        content: [{ type: 'text', text: textOf(message) || '(see attached image)' }, ...images],
      })
      continue
    }
    out.push({ role: 'user', content: textOf(message) })
  }
  flushToolImages()
  return out
}

function toChatTools(tools) {
  return (tools || [])
    .filter((tool) => tool && !tool.deferLoading && tool.name)
    .map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
}

function normalizeUsage(usage) {
  if (!usage) return undefined
  const input = Number(usage.prompt_tokens) || 0
  const output = Number(usage.completion_tokens) || 0
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: Number(usage.total_tokens) || input + output,
    ...(usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens
      ? { cacheReadTokens: usage.prompt_tokens_details.cached_tokens }
      : {}),
  }
}

export class YonyouAdapter {
  constructor({ baseURL, log, errorLog = () => {}, attachments, contextWindows, settings }) {
    this.baseURL = baseURL.replace(/\/+$/, '')
    this.log = log || (() => {})
    this.errorLog = errorLog || (() => {})
    // The host attachment store owns durable image references; without it the
    // adapter can still stream text but cannot materialize inline images.
    this.attachments = attachments
    // Panel-managed per-model ceilings (config `contextWindows`, `{ id: tier }`).
    // The live `settings` handle is preferred: a panel save then changes the
    // advertised windows without recreating the adapter or restarting the plugin.
    this.settings = settings && typeof settings.get === 'function' ? settings : null
    this.contextWindows = contextWindows && typeof contextWindows === 'object' ? contextWindows : {}
    this.cache = { at: 0, models: [] }
  }

  /** Context window for one relay model id, preferring the live panel setting. */
  windowFor(modelId) {
    const contextWindows = this.settings ? this.settings.get().contextWindows : this.contextWindows
    return contextWindowOf(modelId, contextWindows)
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  providerRetryPolicy() {
    return undefined
  }

  /** The service asks every route for request-image pricing; the relay bills per token. */
  imageRequestPricing() {
    return undefined
  }

  /** Default image projection: keep normalized dimensions and byte target. */
  imageRequestTarget(provider, model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }
  }

  /**
   * Resolve every durable image reference in one request into request bytes via
   * the mounted attachment store. Cached per stream call by the caller.
   */
  async resolveRequestImages(messages, model, signal) {
    const refs = collectImageRefs(messages)
    const versions = new Map()
    if (refs.length === 0) return versions
    const store = this.attachments
    if (!store || typeof store.readImageRequest !== 'function') {
      throw new Error('宿主未挂载附件服务，无法读取图片附件')
    }
    const prepared = await Promise.all(
      refs.map((ref) => store.readImageRequest(ref, this.imageRequestTarget('yonyou', model, ref), signal)),
    )
    for (const [index, ref] of refs.entries()) versions.set(ref.attachmentId, prepared[index])
    return versions
  }

  async catalog() {
    const entries = await this.catalogEntries()
    // Windows are applied per call, not baked into the cached catalog: a save
    // in the panel must change them before the 60s cache expires.
    return entries.map((entry) => ({ ...entry, contextWindow: this.windowFor(entry.id) }))
  }

  /** Cached relay model ids/names; windows are applied by {@link catalog}. */
  async catalogEntries() {
    if (Date.now() - this.cache.at < 60000 && this.cache.models.length > 0) return this.cache.models
    // Failures and empty catalogs are cached too: without a negative cache every
    // following step pays the 5s gateway timeout again while it is offline.
    const fallback = () => {
      const models = this.cache.models.length > 0 ? this.cache.models : STATIC_MODELS
      this.cache = { at: Date.now(), models }
      return models
    }
    try {
      const res = await fetch(this.baseURL + '/models', { signal: AbortSignal.timeout(5000) })
      const data = await res.json()
      // When the Yonyou account is signed out the gateway reports it explicitly;
      // expose no models then, so the picker does not offer unusable routes.
      if (data && data.signedIn === false) return []
      const models = (data.data || [])
        .filter((model) => model && model.id)
        .map((model) => ({ id: model.id, name: model.name || model.id }))
      if (models.length === 0) return fallback()
      this.cache = { at: Date.now(), models }
      return models
    } catch (error) {
      this.log('model catalog unavailable: ' + error.message)
      this.errorLog('adapter.catalog', error, { baseURL: this.baseURL, cachedModels: this.cache.models.length })
      return fallback()
    }
  }

  /** Catalog entries as the LLM service validates them: provider/id/name only. */
  async listModels(provider = 'yonyou') {
    return (await this.catalog()).map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: inputModalitiesOf(entry.id),
    }))
  }

  async resolveModel(provider, model) {
    const found = (await this.catalog()).find((entry) => entry.id === model)
    return {
      provider,
      id: model,
      name: found ? found.name : model,
      context: { contextWindow: found ? found.contextWindow : this.windowFor(model) },
      inputModalities: inputModalitiesOf(model),
      reasoning: { efforts: REASONING_EFFORTS, defaultEffort: 'default' },
    }
  }

  async prepareCall(provider, model) {
    const resolved = await this.resolveModel(provider, model)
    return { model: resolved, stream: (options) => this.stream(options) }
  }

  /** Stream one chat completion and translate OpenAI SSE into harness chunks. */
  async *stream(options) {
    let requestImages
    try {
      requestImages = await this.resolveRequestImages(options.messages || [], options.model, options.signal)
    } catch (error) {
      // Aborts are the user/engine cancelling, not a failure: no error log and
      // an `aborted` finish, so the harness does not report a bogus error.
      if (options.signal && options.signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }
        return
      }
      this.errorLog('adapter.images', error, { model: options.model })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: '图片附件读取失败：' + String(error && error.message ? error.message : error),
            code: 'YONYOU_IMAGE',
          },
        },
      }
      return
    }
    const body = {
      model: options.model,
      messages: toChatMessages(options, requestImages),
      stream: true,
      stream_options: { include_usage: true },
    }
    const tools = toChatTools(options.tools)
    if (tools.length > 0) body.tools = tools
    if (options.maxTokens) body.max_tokens = options.maxTokens
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    // The platform's own client only distinguishes "model default" (field omitted)
    // from "max"; every other enum value it accepts behaves inconsistently per model.
    if (options.reasoningEffort === 'max') body.reasoning_effort = 'max'

    let response
    try {
      response = await fetch(this.baseURL + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer yonyou-local-gateway' },
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      // An aborted fetch is a cancellation, not a gateway failure: log nothing
      // and report `aborted`, so the conversation does not show a bogus error.
      if (options.signal && options.signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }
        return
      }
      this.errorLog('adapter.gateway', error, { baseURL: this.baseURL, model: options.model })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: describeFailure(error.message, { code: 'YONYOU_GATEWAY' }), code: 'YONYOU_GATEWAY' },
        },
      }
      return
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      let parsed
      try {
        parsed = JSON.parse(detail)
      } catch {}
      const message = parsed?.error?.message || parsed?.message || detail
      const raw = [message, parsed?.error?.code, parsed?.error?.type].filter(Boolean).join(' ')
      const code = isContextOverflow(raw) ? 'CONTEXT_WINDOW_EXCEEDED' : 'YONYOU_RELAY'
      this.errorLog('adapter.relay', new Error(String(message).slice(0, 500) || `HTTP ${response.status}`), {
        baseURL: this.baseURL,
        model: options.model,
        httpStatus: response.status,
        code,
        detail: String(detail).slice(0, 300),
      })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: describeFailure(String(message).slice(0, 500) || `HTTP ${response.status}`, {
              code,
              httpStatus: response.status,
            }),
            code,
          },
        },
      }
      return
    }

    let nextIndex = 0
    let reasoning = undefined
    let text = undefined
    const calls = []
    let usage
    let finishReason
    let sawPayload = false
    let streamError

    const closeReasoning = function* () {
      if (reasoning) {
        yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } }
        reasoning = undefined
      }
    }
    const closeText = function* () {
      if (text) {
        yield { type: 'block-end', index: text.index, block: { type: 'text', text: text.text } }
        text = undefined
      }
    }
    const closeCalls = function* () {
      for (const call of calls) {
        if (!call.closed) {
          call.closed = true
          yield { type: 'block-end', index: call.index, block: { type: 'tool-call', id: call.id || '', name: call.name || '', arguments: call.arguments || '{}' } }
        }
      }
    }

    const decoder = new TextDecoder()
    let buffer = ''
    const reader = response.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline
        while (!streamError && (newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') continue
          let event
          try {
            event = JSON.parse(payload)
          } catch {
            continue
          }
          sawPayload = true
          if (event.error) {
            streamError = event.error.message || JSON.stringify(event.error)
            break
          }
          if (event.usage) usage = event.usage
          const choice = event.choices && event.choices[0]
          if (!choice) continue
          const delta = choice.delta || {}
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            if (!reasoning) {
              yield* closeText()
              yield* closeReasoning()
              reasoning = { index: nextIndex++, text: '' }
              yield { type: 'block-start', index: reasoning.index, blockType: 'reasoning' }
            }
            reasoning.text += delta.reasoning_content
            yield { type: 'reasoning-delta', index: reasoning.index, text: delta.reasoning_content }
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (!text) {
              yield* closeReasoning()
              text = { index: nextIndex++, text: '' }
              yield { type: 'block-start', index: text.index, blockType: 'text' }
            }
            text.text += delta.content
            yield { type: 'text-delta', index: text.index, text: delta.content }
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const fragment of delta.tool_calls) {
              const slot = typeof fragment.index === 'number' ? fragment.index : calls.length
              let call = calls.find((entry) => entry.slot === slot)
              if (!call) {
                yield* closeReasoning()
                yield* closeText()
                call = { slot, index: nextIndex++, id: '', name: '', arguments: '' }
                calls.push(call)
                yield { type: 'block-start', index: call.index, blockType: 'tool-call' }
              }
              if (fragment.id) call.id = fragment.id
              if (fragment.function && fragment.function.name) call.name = fragment.function.name
              const argumentsDelta = fragment.function && fragment.function.arguments ? fragment.function.arguments : ''
              if (argumentsDelta) call.arguments += argumentsDelta
              yield {
                type: 'tool-call-delta',
                index: call.index,
                id: call.id || '',
                ...(call.name ? { name: call.name } : {}),
                argumentsDelta,
              }
            }
          }
          if (choice.finish_reason) finishReason = choice.finish_reason
        }
        // A relay error event ends the SSE stream; stop draining the body.
        if (streamError) break
      }
    } catch (error) {
      const aborted = Boolean(options.signal && options.signal.aborted)
      if (!aborted) this.errorLog('adapter.stream', error, { baseURL: this.baseURL, model: options.model, sawPayload })
      // A cancelled stream has no usage: only report real upstream counters.
      const normalizedUsage = normalizeUsage(usage)
      if (normalizedUsage) yield { type: 'usage', usage: normalizedUsage }
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } }
          : { kind: 'error', failure: { message: describeFailure(error.message, { code: 'YONYOU_STREAM' }), code: 'YONYOU_STREAM' } },
      }
      return
    } finally {
      // Release the relay socket when the consumer stops early (stop button,
      // aborted request) or when a stream error ended the read loop.
      await reader.cancel().catch(() => {})
    }

    if (streamError) {
      yield* closeReasoning()
      yield* closeText()
      yield* closeCalls()
      const normalizedError = normalizeUsage(usage)
      if (normalizedError) yield { type: 'usage', usage: normalizedError }
      const code = isContextOverflow(streamError) ? 'CONTEXT_WINDOW_EXCEEDED' : 'YONYOU_STREAM'
      this.errorLog('adapter.stream', new Error(String(streamError).slice(0, 500)), {
        baseURL: this.baseURL,
        model: options.model,
        code,
      })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: describeFailure(String(streamError).slice(0, 500), { code }),
            code,
          },
        },
      }
      return
    }

    yield* closeReasoning()
    yield* closeText()
    yield* closeCalls()

    const normalized = normalizeUsage(usage)
    if (normalized) yield { type: 'usage', usage: normalized }

    if (finishReason === 'tool_calls') {
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (finishReason === 'length') {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
      return
    }
    if (!sawPayload && !finishReason) {
      this.errorLog('adapter.stream', new Error('Yonyou relay returned an empty stream'), { baseURL: this.baseURL, model: options.model, code: 'EMPTY_RESPONSE' })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: describeFailure('empty stream', { code: 'EMPTY_RESPONSE' }), code: 'EMPTY_RESPONSE' },
        },
      }
      return
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
