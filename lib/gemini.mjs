// The language server's Cloud Code envelope on one side, magpie's Gemini endpoint on
// the other.
//
// A v1internal:streamGenerateContent request is {model, project, requestId, userAgent,
// requestType, request}, where request is a Gemini GenerateContentRequest plus Cloud
// Code's own sessionId and labels. Its stream answers `data: {"response": <chunk>}`.

// The fields of request a Gemini endpoint takes; project, labels and every header of
// the language server's (its Google token included) stay behind.
const GEMINI_FIELDS = ['contents', 'systemInstruction', 'tools', 'toolConfig', 'generationConfig', 'safetySettings']

// Cloud Code requests are protobuf JSON, where a Schema's int64 fields are strings
// ("maxItems": "12"). Google takes them; magpie hands the schema on as JSON Schema,
// which vendors check, and they refuse a string there. Numbers they become.
const NUMERIC_KEYWORDS = new Set(['maxItems', 'minItems', 'maxProperties', 'minProperties', 'maxLength', 'minLength', 'minimum', 'maximum'])

export function numericSchemas(node) {
  if (Array.isArray(node)) {
    for (const item of node) numericSchemas(item)
    return node
  }
  if (!node || typeof node !== 'object') return node
  for (const [key, value] of Object.entries(node)) {
    if (NUMERIC_KEYWORDS.has(key) && typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) node[key] = Number(value)
    else if (value && typeof value === 'object') numericSchemas(value)
  }
  return node
}

// The language server sends a turn's tool results in a content of the "model".
// Gemini's API takes them from the user, and endpoints that check roles refuse them
// otherwise; a content holding other parts too is split, those parts first.
export function toolResultsFromUser(contents) {
  const out = []
  for (const content of contents) {
    const parts = Array.isArray(content?.parts) ? content.parts : []
    const results = parts.filter(p => p?.functionResponse)
    if (content?.role !== 'model' || !results.length) {
      out.push(content)
      continue
    }
    const rest = parts.filter(p => !p?.functionResponse)
    if (rest.length) out.push({ ...content, parts: rest })
    out.push({ ...content, role: 'user', parts: results })
  }
  return out
}

export function magpieRequest(request, effort) {
  const out = {}
  for (const key of GEMINI_FIELDS) {
    if (request?.[key] !== undefined) out[key] = structuredClone(request[key])
  }
  if (Array.isArray(out.contents)) out.contents = toolResultsFromUser(out.contents)
  if (out.tools) numericSchemas(out.tools)
  if (out.generationConfig?.responseSchema) numericSchemas(out.generationConfig.responseSchema)
  const config = { ...(out.generationConfig || {}) }
  // The language server asks for a thinking budget it derived from the catalogue
  // entry (0 when it says no thinking). The level picked in its menu is what counts.
  delete config.thinkingConfig
  if (effort) config.thinkingConfig = { thinkingLevel: effort, includeThoughts: true }
  if (Object.keys(config).length) out.generationConfig = config
  else delete out.generationConfig
  return out
}

// magpie's Gemini path keeps the model in the URL; model ids hold slashes, and the
// method is what follows the last colon.
export function magpiePath(ref, stream) {
  const model = ref.split('/').map(encodeURIComponent).join('/')
  return `/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
}

export function sseEvent(chunk) {
  return `data: ${JSON.stringify({ response: chunk })}\r\n\r\n`
}

// Splits a server-sent event stream into the JSON of each event's data.
export class SSEParser {
  constructor() {
    this.buffer = ''
  }

  push(text) {
    this.buffer += text
    if (!text.includes('\n')) return []
    const events = []
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer)
      if (!match) break
      const block = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
      if (!data || data === '[DONE]') continue
      events.push(data)
    }
    return events
  }

  end() {
    const rest = this.buffer.trim()
    this.buffer = ''
    if (!rest) return []
    return this.push(rest + '\n\n')
  }
}

export function partsOf(chunk) {
  return (chunk?.candidates || []).flatMap(c => c?.content?.parts || [])
}

// What a failed magpie request says, short enough for the language server's error.
export function errorMessage(status, text) {
  let message = ''
  try {
    const parsed = JSON.parse(text)
    message = parsed?.error?.message || parsed?.message || ''
  } catch {}
  if (!message) message = String(text || '').trim()
  if (message.length > 600) message = message.slice(0, 600) + '…'
  return `magpie answered ${status}${message ? ': ' + message : ''}`
}

export function cloudCodeError(status, message) {
  return JSON.stringify({ error: { code: status, message, status: status === 400 ? 'FAILED_PRECONDITION' : 'UNAVAILABLE' } })
}
