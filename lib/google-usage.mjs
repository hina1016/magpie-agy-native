// Observe Cloud Code replies as they pass and report token counts to magpie.
import { createHash } from 'node:crypto'
import { SSEParser } from './gemini.mjs'
import { askJSON } from './local.mjs'
import { splitEffort } from './models.mjs'

const MAX_BUFFER = 32 * 1024 * 1024
const rejectedFields = new WeakMap()

export function googleGeneration({ model, requestId, requestType }, body) {
  const rid = typeof requestId === 'string' && requestId.trim()
    ? requestId.trim() : `agy-native-${createHash('sha256').update(body).digest('hex')}`
  return {
    rid, agent: 'agy-native', provider: 'google', wire: model, ...splitEffort(model),
    kind: typeof requestType === 'string' ? requestType : undefined,
  }
}

export function createGoogleUsageReader() {
  const decoder = new TextDecoder()
  const counts = {
    promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0,
    thoughtsTokenCount: 0, totalTokenCount: 0, toolUsePromptTokenCount: 0,
  }
  let parser
  let json = ''
  let skipped = false

  function read(text) {
    if (!text.includes('"usageMetadata"')) return
    let data
    try { data = JSON.parse(text) } catch { return }
    for (const chunk of Array.isArray(data) ? data : [data]) {
      const usage = chunk?.response?.usageMetadata ?? chunk?.usageMetadata
      if (!usage) continue
      if (usage.candidatesTokenCount || usage.thoughtsTokenCount) counts.totalTokenCount = 0
      for (const field of Object.keys(counts)) {
        const value = usage[field]
        if (Number.isSafeInteger(value) && value > 0) counts[field] = value
      }
    }
  }

  function push(bytes) {
    if (skipped) return
    try {
      const text = decoder.decode(bytes, { stream: true })
      if (!parser && !json) {
        const first = text.trimStart()[0]
        if (!first) return
        if (first !== '{' && first !== '[') parser = new SSEParser()
      }
      if (parser) {
        for (const event of parser.push(text)) read(event)
      } else {
        json += text
      }
      if ((parser?.buffer.length ?? json.length) <= MAX_BUFFER) return
    } catch {}
    skipped = true
    parser = undefined
    json = ''
  }

  function end() {
    if (skipped) return
    if (parser) {
      for (const event of parser.push(decoder.decode())) read(event)
      for (const event of parser.end()) read(event)
    } else {
      read(json + decoder.decode())
    }
    const {
      promptTokenCount: prompt, cachedContentTokenCount: cached, candidatesTokenCount: candidates,
      thoughtsTokenCount: thoughts, totalTokenCount: total, toolUsePromptTokenCount: tools,
    } = counts
    if (!prompt && !cached && !candidates && !thoughts) return
    const included = candidates >= thoughts && total === prompt + tools + candidates
    return {
      in: Math.max(0, prompt - cached), cache_read: cached,
      out: included ? candidates : candidates + thoughts, reasoning: thoughts,
    }
  }

  return { push, end }
}

export async function reportGoogleUsage(state, headers, record, log) {
  const url = state.gatewayUrl.replace(/\/+$/, '') + '/v1/magpie/usage/requests'
  if (!rejectedFields.has(state)) rejectedFields.set(state, new Set())
  const rejected = rejectedFields.get(state)
  for (;;) {
    const row = { ...record }
    if (rejected.has('wire')) row.req = row.wire
    for (const field of rejected) delete row[field]
    const reply = await askJSON(url, { method: 'POST', headers, body: JSON.stringify(row), timeout: 3000 })
    if (reply?.status >= 200 && reply.status < 300) return
    const field = reply?.json?.error?.param
    if (reply?.status !== 400 || !['kind', 'wire', 'req'].includes(field) || !row[field]) {
      log('warn', `Google usage report failed: ${reply ? `HTTP ${reply.status}` : 'magpie unreachable or timed out'}`)
      return
    }
    if (!rejected.has(field)) log('warn', `magpie refused Google usage field ${field}, reporting without it`)
    rejected.add(field)
  }
}
