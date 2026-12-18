// Observe Cloud Code replies as they pass and report token counts to magpie.
import { createHash } from 'node:crypto'
import { SSEParser } from './gemini.mjs'
import { askJSON } from './local.mjs'
import { splitEffort } from './models.mjs'

const MAX_BUFFER = 32 * 1024 * 1024
const rejectsReq = new WeakSet()

export function googleGeneration({ model, requestId }, body, userAgent) {
  const rid = typeof requestId === 'string' && requestId.trim()
    ? requestId.trim() : `agy-native-${createHash('sha256').update(body).digest('hex')}`
  // magpie matches a desktop or CLI step to a report by tokens and time only
  // for these two agents with no session. Cloud Code's sessionId would defeat
  // that match. The envelope calls both clients antigravity, so use the header.
  const agent = /^antigravity\/cli(?:\/|\s|$)/i.test(userAgent) ? 'agy' : 'antigravity'
  return { rid, agent, provider: 'google', req: model, ...splitEffort(model) }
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
  const row = { ...record }
  if (rejectsReq.has(state)) delete row.req
  const post = () => askJSON(url, { method: 'POST', headers, body: JSON.stringify(row), timeout: 3000 })
  let reply = await post()
  if (row.req && reply?.status === 400 && reply.json?.error?.param === 'req') {
    if (!rejectsReq.has(state)) log('warn', 'magpie refused Google usage field req, reporting without it')
    rejectsReq.add(state)
    delete row.req
    reply = await post()
  }
  if (reply?.status >= 200 && reply.status < 300) return
  log('warn', `Google usage report failed: ${reply ? `HTTP ${reply.status}` : 'magpie unreachable or timed out'}`)
}
