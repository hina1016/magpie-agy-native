import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGoogleUsageReader, googleGeneration } from '../lib/google-usage.mjs'

test('magpie can match the report to the local step even when both clients send the same envelope', () => {
  const envelope = { model: 'gemini-4-carbon-high', requestId: 'request/1', userAgent: 'antigravity', request: { sessionId: '-42' } }
  const body = Buffer.from(JSON.stringify(envelope))
  for (const [header, agent] of [
    ['antigravity/cli/1.6.0', 'agy'], ['antigravity/hub/2.37.0', 'antigravity'],
    ['antigravity/client', 'antigravity'], [undefined, 'antigravity'],
  ]) {
    assert.deepEqual(googleGeneration(envelope, body, header), {
      rid: 'request/1', agent, provider: 'google', req: 'gemini-4-carbon-high', model: 'gemini-4-carbon', effort: 'high',
    })
  }
})

function readUsage(text) {
  const reader = createGoogleUsageReader()
  const bytes = Buffer.from(text)
  for (let index = 0; index < bytes.length; index++) reader.push(bytes.subarray(index, index + 1))
  return reader.end()
}

test('usage survives arbitrary UTF-8 splits, CRLF, multiline SSE and a final event without a separator', () => {
  const text = [
    ': keepalive\r\n\r\n',
    'data: {"response":{"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":2}}}\r\n\r\n',
    'data: {"response":{"candidates":[{"text":"输出"}],\r\n',
    'data: "usageMetadata":{"cachedContentTokenCount":7,"candidatesTokenCount":6,"thoughtsTokenCount":3}}}',
  ].join('')
  assert.deepEqual(readUsage(text), { in: 13, cache_read: 7, out: 9, reasoning: 3 })
})

test('bare Gemini JSON and arrays of Cloud Code chunks use cumulative, nonnegative counters', () => {
  const usageMetadata = { promptTokenCount: 10, cachedContentTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 14 }
  const expected = { in: 0, cache_read: 12, out: 4, reasoning: 2 }
  assert.deepEqual(readUsage(JSON.stringify({ usageMetadata })), expected)
  assert.deepEqual(readUsage(JSON.stringify([
    { response: { usageMetadata: { candidatesTokenCount: 1 } } }, { response: { usageMetadata } }, {},
  ])), expected)
})

test('a previous total cannot decide whether a later candidate count includes thoughts', () => {
  const text = [
    'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2,"thoughtsTokenCount":3,"totalTokenCount":15}}\n\n',
    'data: {"usageMetadata":{"candidatesTokenCount":5,"thoughtsTokenCount":4}}\n\n',
  ].join('')
  assert.deepEqual(readUsage(text), { in: 10, cache_read: 0, out: 9, reasoning: 4 })
})

test('broken replies, empty metadata and usage inside generated content are ignored', () => {
  for (const text of [
    '', '{"usageMetadata":', 'data: {"usageMetadata":broken}\n\ndata: [DONE]\n\n',
    '{"response":{"usageMetadata":{}}}', '{"usageMetadata":{"candidatesTokenCount":-5,"promptTokenCount":"oops"}}',
    '{"response":{"candidates":[{"usageMetadata":{"promptTokenCount":2000}}]}}',
  ]) assert.equal(readUsage(text), undefined)
})
