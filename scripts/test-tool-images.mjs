/**
 * Regression: tool-result images must not wedge a `user` message between two
 * `tool` replies.
 *
 * chat-completions requires every `tool_call_id` answer to follow the assistant
 * `tool_calls` message directly. The relay rejected a session with HTTP 400
 * ("An assistant message with 'tool_calls' must be followed by tool messages
 * responding to each 'tool_call_id'. (insufficient tool messages following
 * tool_calls message)") after the model called read_image twice in one step:
 * the adapter used to emit tool(A), user(image A), tool(B), user(image B), so
 * tool B no longer followed the assistant turn. The whole history is resent on
 * every step, so one such step poisoned the session until a new one was opened.
 *
 * Run: node scripts/test-tool-images.mjs
 */

import assert from 'node:assert/strict'
import { toChatMessages } from '../adapter.js'

function okay(message) {
  console.log('ok - ' + message)
}

function toolCall(id) {
  return { type: 'tool-call', id, name: 'read_image', arguments: '{}' }
}

function toolResult(id, { text = 'image/png image, 100x100 px', image = true } = {}) {
  const content = [{ type: 'text', text }]
  if (image) {
    content.push({
      type: 'image',
      attachment: { attachmentId: 'sha256:' + id, mediaType: 'image/png', bytes: 12, name: id + '.png' },
    })
  }
  return { role: 'tool', toolCallId: id, content }
}

function assistant(calls) {
  return { role: 'assistant', content: calls.map((id) => toolCall(id)) }
}

/** Every assistant tool_calls turn must be answered by exactly its tool replies. */
function assertToolRepliesAdjacent(chat) {
  for (let index = 0; index < chat.length; index++) {
    const message = chat[index]
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue
    const expected = message.tool_calls.map((call) => call.id)
    const actual = chat.slice(index + 1, index + 1 + expected.length)
    assert.ok(
      actual.every((entry) => entry.role === 'tool'),
      'a non-tool message interrupts the tool replies at chat index ' + index,
    )
    assert.deepEqual(actual.map((entry) => entry.tool_call_id), expected)
    const next = chat[index + 1 + expected.length]
    assert.notEqual(next && next.role, 'tool', 'more tool replies than tool_calls at chat index ' + index)
  }
}

// Resolve attachment references to bytes, like the live adapter does.
function imagesFor(...ids) {
  return new Map(ids.map((id) => ['sha256:' + id, { data: Buffer.from('png'), mediaType: 'image/png' }]))
}

// 1. Two image-bearing tool results in one step keep the tool run contiguous ---
{
  const messages = [assistant(['call_a', 'call_b']), toolResult('call_a'), toolResult('call_b')]
  const chat = toChatMessages({ messages }, imagesFor('call_a', 'call_b'))
  assert.deepEqual(chat.map((entry) => entry.role), ['assistant', 'tool', 'tool', 'user'])
  assert.deepEqual(chat[1].tool_call_id, 'call_a')
  assert.deepEqual(chat[2].tool_call_id, 'call_b')
  const parts = chat[3].content
  assert.equal(parts[0].type, 'text')
  assert.deepEqual(parts.slice(1).map((part) => part.type), ['image_url', 'image_url'])
  assertToolRepliesAdjacent(chat)
  okay('two tool images are replayed after the whole tool run')
}

// 2. One image-bearing tool result still trails the tool reply ----------------
{
  const messages = [assistant(['call_a']), toolResult('call_a'), { role: 'user', content: [{ type: 'text', text: 'next' }] }]
  const chat = toChatMessages({ messages }, imagesFor('call_a'))
  assert.deepEqual(chat.map((entry) => entry.role), ['assistant', 'tool', 'user', 'user'])
  assertToolRepliesAdjacent(chat)
  okay('a single tool image keeps its user turn after the tool reply')
}

// 3. Text-only tool results stay untouched -----------------------------------
{
  const messages = [assistant(['call_a', 'call_b']), toolResult('call_a', { image: false }), toolResult('call_b', { image: false })]
  const chat = toChatMessages({ messages }, undefined)
  assert.deepEqual(chat.map((entry) => entry.role), ['assistant', 'tool', 'tool'])
  assertToolRepliesAdjacent(chat)
  okay('text-only tool results add no extra user turn')
}

// 4. Images of an earlier tool run are not carried into the next one ----------
{
  const messages = [
    assistant(['call_a']),
    toolResult('call_a'),
    assistant(['call_b']),
    toolResult('call_b'),
    { role: 'user', content: [{ type: 'text', text: 'go on' }] },
  ]
  const chat = toChatMessages({ messages }, imagesFor('call_a', 'call_b'))
  assert.deepEqual(chat.map((entry) => entry.role), ['assistant', 'tool', 'user', 'assistant', 'tool', 'user', 'user'])
  assertToolRepliesAdjacent(chat)
  okay('each tool image lands after its own tool run')
}

// 5. Only the image-bearing replies of a mixed run are replayed ---------------
{
  const messages = [assistant(['call_a', 'call_b']), toolResult('call_a', { image: false }), toolResult('call_b')]
  const chat = toChatMessages({ messages }, imagesFor('call_b'))
  assert.deepEqual(chat.map((entry) => entry.role), ['assistant', 'tool', 'tool', 'user'])
  const parts = chat[3].content
  assert.equal(parts.length, 2, 'exactly one image part for the one image-bearing reply')
  assertToolRepliesAdjacent(chat)
  okay('mixed text/image tool results keep the tool run contiguous')
}
