// The endpoint between a stand-in for Google's Cloud Code and a stand-in for
// magpie's gateway, asked as Antigravity's language server asks it.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import { createProxy, callerRefusal, magpieHeaders } from '../lib/proxy.mjs'
import { createGoogleTransport } from '../lib/google-transport.mjs'
import { PLACEHOLDER_SIGNATURE } from '../lib/signatures.mjs'
import { ID_PREFIX } from '../lib/models.mjs'
import { NAME, VERSION } from '../lib/paths.mjs'
import { request } from './request.mjs'
import { tempDir } from './tempdir.mjs'

const CATALOGUE = {
  models: {
    'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', maxTokens: 1048576 },
    'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', model: 'MODEL_PLACEHOLDER_M402', apiProvider: 'API_PROVIDER_ANTHROPIC_VERTEX' },
  },
  groupedModels: { 'gemini-4-neon': { displayName: 'Gemini 4 Neon' } },
  agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-high', 'claude-opus-5-5-high'] }] }],
}
const EXPERIMENTS = {
  experimentIds: [7],
  flags: [
    { name: 'enable-orchestrator-model-selection', boolValue: true },
    { name: 'orchestrator-model-roles', stringValue: '{"orchestrators":["gemini-4-neon"],"executors":["gemini-4-hydrogen"]}' },
    { name: 'use-aicode-mendel', boolValue: true },
  ],
}
const MODELS = [
  { id: 'acme/gpt-6.2-sol', name: 'GPT-6.2 Sol', context: 922000, output: 128000, images: true, efforts: ['low', 'high'] },
  { id: 'deepseek/v4-pro', name: 'DeepSeek V4 Pro', context: 1048576, output: 65536, images: false, efforts: [] },
  { id: 'acme/broken-model', name: 'Broken', context: 200000, output: 8192, efforts: [] },
]

const google = []
const magpie = []
const reports = []
const logs = []
const googleReply = JSON.stringify({
  response: {
    candidates: [{ content: { parts: [{ text: 'PRIVATE-REPLY' }] } }],
    usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 4, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 17 },
  },
})
const googleStream = [
  'data: {"response":{"usageMetadata":{"promptTokenCount":12,"cachedContentTokenCount":4,"candidatesTokenCount":1}}}\r\n\r\n',
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}}\n\n',
  'data: {"usageMetadata":broken}\n\n',
  'data: {"response":{"usageMetadata":{"candidatesTokenCount":5,"thoughtsTokenCount":2,"totalTokenCount":17}}}\r\n\r\n',
  'data: [DONE]\r\n\r\n',
].join('')
let googleServer, magpieServer, proxy, base, dir, stateFile, magpieUrl, googleUrl
let failReport

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
async function waitFor(check) {
  const until = Date.now() + 2000
  while (!check() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(check(), 'expected the background usage report')
}
async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}
let tick = 0
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state))
  const when = new Date(Date.now() + ++tick * 1000)
  fs.utimesSync(stateFile, when, when)
}
function events(text) {
  return text.split(/\r?\n\r?\n/).filter(Boolean).map(block => JSON.parse(block.replace(/^data: /, '')))
}
function post(pathname, body, headers = {}) {
  return request(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer GOOGLE-TOKEN', ...headers },
    body: JSON.stringify(body),
  })
}
const envelope = (model, request = {}) => ({
  model, project: 'projects/p', requestId: 'agent/1', userAgent: 'antigravity', requestType: 'agent',
  request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], sessionId: '-42', labels: { x: 'y' },
    generationConfig: { maxOutputTokens: 100, thinkingConfig: { includeThoughts: false, thinkingBudget: 0 } }, ...request },
})

const handoff = { id: 'plan_1', name: 'exit_plan_mode', args: { plan: 'Reply OK.' } }
function plannerReply(request, cloudCode) {
  if (!request.tools?.some(t => t.functionDeclarations?.some(f => f.name === handoff.name))) return
  const part = { functionCall: handoff }
  if (!cloudCode) part.thoughtSignature = 'PLANNER-SIG'
  const response = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }] }
  return 'data: ' + JSON.stringify(cloudCode ? { response } : response) + '\n\n'
}

before(async () => {
  googleServer = http.createServer(async (req, res) => {
    const body = await bodyOf(req)
    google.push({ path: req.url, auth: req.headers.authorization, body })
    if (req.url === '/v1internal:fetchAvailableModels') {
      const json = JSON.stringify(CATALOGUE)
      if (/gzip/.test(req.headers['accept-encoding'] || '')) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(zlib.gzipSync(json))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(json)
      }
      return
    }
    if (req.url === '/v1internal:listExperiments') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(zlib.gzipSync(JSON.stringify(EXPERIMENTS)))
      return
    }
    if (req.url === '/v1internal:generateContent' || req.url === '/v1internal:fetchUserInfo') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(googleReply)
      return
    }
    if (req.url.startsWith('/v1internal:streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const { model, request } = JSON.parse(body)
      const plan = plannerReply(request, true)
      if (plan) return res.end(plan)
      if (model === 'gemini-4-carbon-low') {
        res.write(googleStream.slice(0, 32))
        res.end(googleStream.slice(32))
        return
      }
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"from google"}]}}]}}\r\n\r\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":"google"}')
  })
  magpieServer = http.createServer(async (req, res) => {
    const body = await bodyOf(req)
    const entry = { method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body || '{}') }
    if (req.url === '/v1/magpie/usage/requests') {
      reports.push(entry)
      if (entry.body.rid === 'failure') {
        failReport = () => {
          res.writeHead(503)
          res.end('PRIVATE-GATEWAY-ERROR')
        }
        return
      }
      // magpie 0.1.6482 accepts req, older gateways may lack that field too.
      const refused = entry.body.rid?.startsWith('legacy/') ? ['kind', 'wire', 'req'] : ['kind', 'wire']
      const param = refused.find(field => field in entry.body)
      if (param) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { index: 0, param, type: 'invalid_request_error' } }))
        return
      }
      res.end('{"accepted":1,"skipped":0}')
      return
    }
    magpie.push(entry)
    if (req.url.includes('broken-model') && body.includes('PRIVATE-ECHO')) {
      if (req.url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: {"error":{"message":"PRIVATE-ECHO"}}\n\n')
      } else {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end('{"error":{"message":"PRIVATE-ECHO"}}')
      }
      return
    }
    if (req.url.includes('broken-model')) {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"code":429,"message":"every account is used up"}}')
      return
    }
    if (req.url.includes(':generateContent')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'whole' }] } }], usageMetadata: { promptTokenCount: 7 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const plan = plannerReply(entry.body, false)
    if (plan) return res.end(plan)
    res.write('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hel"}]}}]}\n\n')
    res.write('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"lo"},{"functionCall":{"id":"c1","name":"view_file","args":{"path":"a"}},"thoughtSignature":"REAL-SIG"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3,"totalTokenCount":15}}\n\n')
    res.end()
  })
  const googlePort = await listen(googleServer)
  googleUrl = `http://127.0.0.1:${googlePort}`
  const magpiePort = await listen(magpieServer)
  magpieUrl = `http://127.0.0.1:${magpiePort}`
  dir = tempDir('agy-native-proxy-')
  stateFile = path.join(dir, 'agy-native.json')
  writeState({ enabled: true, gatewayUrl: magpieUrl, models: MODELS })
  proxy = createProxy({
    stateFile, dataDir: path.join(dir, 'data'), googleTransport: createGoogleTransport({ origin: googleUrl }), token: 'secret',
    log: (level, message) => logs.push(`${level} ${message}`),
  })
  const address = await proxy.listen(0)
  base = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await proxy.close()
  for (const server of [googleServer, magpieServer]) {
    server.closeAllConnections()
    server.close()
  }
})

test('the catalogue keeps every Google entry and gains magpie entries', async () => {
  const response = await post('/v1internal:fetchAvailableModels', { project: 'projects/p' }, { 'accept-encoding': 'gzip' })
  assert.equal(response.status, 200)
  const catalogue = await response.json()
  for (const [id, entry] of Object.entries(CATALOGUE.models)) assert.deepEqual(catalogue.models[id], entry)
  const ids = Object.keys(catalogue.models).filter(id => id.startsWith('magpie-'))
  assert.deepEqual(ids.sort(), ['magpie-acme-broken-model', 'magpie-acme-gpt-6.2-sol-high', 'magpie-acme-gpt-6.2-sol-low', 'magpie-deepseek-v4-pro'])
  assert.equal(catalogue.models['magpie-acme-gpt-6.2-sol-high'].apiProvider, 'API_PROVIDER_OPENAI_RESPONSES_VERTEX')
  assert.equal(catalogue.agentModelSorts[0].groups[0].modelIds.length, 6)
  const asked = google.at(-1)
  assert.equal(asked.path, '/v1internal:fetchAvailableModels')
  assert.equal(asked.auth, 'Bearer GOOGLE-TOKEN', "Google gets the language server's own request")
})

test("magpie's models join the Orchestrator roles Google's experiments name", async () => {
  const response = await post('/v1internal:listExperiments', { project: 'projects/p' }, { 'accept-encoding': 'gzip' })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.flags[0], EXPERIMENTS.flags[0])
  const roles = JSON.parse(body.flags[1].stringValue)
  assert.equal(roles.orchestrators[0], 'gemini-4-neon')
  assert.equal(roles.executors[0], 'gemini-4-hydrogen')
  for (const id of ['magpie-acme-gpt-6.2-sol', 'magpie-deepseek-v4-pro']) {
    assert.ok(roles.orchestrators.includes(id), id)
    assert.ok(roles.executors.includes(id), id)
  }
  assert.deepEqual(body.flags[2], { name: 'use-aicode-mendel', boolValue: false }, 'flag polls stay where the endpoint sees them')
  assert.equal(google.at(-1).auth, 'Bearer GOOGLE-TOKEN')
})

test('a magpie model is served by magpie, without the Google token or Cloud Code fields', async () => {
  const before = google.length
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-acme-gpt-6.2-sol-high'))
  assert.equal(response.status, 200)
  const chunks = events(await response.text())
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks.flatMap(c => c.response.candidates[0].content.parts.filter(p => p.text).map(p => p.text)), ['Hel', 'lo'])
  const call = chunks[1].response.candidates[0].content.parts[1]
  assert.equal(call.thoughtSignature, PLACEHOLDER_SIGNATURE, "magpie's signature never reaches the language server")
  assert.equal(chunks[1].response.usageMetadata.promptTokenCount, 12, 'usage reaches the language server, which compacts by it')
  const asked = magpie.at(-1)
  assert.equal(asked.path, '/v1beta/models/acme/gpt-6.2-sol:streamGenerateContent?alt=sse')
  assert.equal(asked.headers.authorization, undefined)
  assert.equal(asked.headers['user-agent'], NAME + '/' + VERSION)
  assert.equal(asked.headers['x-magpie-session'], 'agy--42')
  assert.deepEqual(Object.keys(asked.body).sort(), ['contents', 'generationConfig'])
  assert.deepEqual(asked.body.generationConfig, { maxOutputTokens: 100, thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } })
  assert.equal(google.length, before, 'nothing went to Google')
})

test('the history sent back to magpie carries magpie its signature again', async () => {
  const sessionId = 'level-change'
  const first = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-acme-gpt-6.2-sol-high', { sessionId }))
  const call = events(await first.text())[1].response.candidates[0].content.parts[1]
  const request = {
    sessionId,
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [call] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'view_file', response: { output: 'x' } } }] },
    ],
  }
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-acme-gpt-6.2-sol-low', request))
  await response.text()
  const asked = magpie.at(-1)
  assert.equal(asked.body.contents[1].parts[0].thoughtSignature, 'REAL-SIG')
  assert.equal(asked.body.generationConfig.thinkingConfig.thinkingLevel, 'low')
})

test('Orchestrator hands the plan and tool result to the selected executor in the same session', async () => {
  const high = 'magpie-acme-gpt-6.2-sol-high'
  const googleModel = 'gemini-4-neon-high'
  const endpoint = '/v1internal:streamGenerateContent?alt=sse'
  const tools = [{ functionDeclarations: [{ name: handoff.name }] }]
  const result = { functionResponse: { id: handoff.id, name: handoff.name, response: { output: 'Approved' } } }
  for (const [planner, executor] of [[high, 'magpie-deepseek-v4-pro'], [high, googleModel], [googleModel, 'magpie-acme-gpt-6.2-sol-low']]) {
    const sessionId = 'handoff-' + executor
    const first = envelope(planner, { sessionId, tools })
    const reply = await post(endpoint, first)
    const plan = events(await reply.text())[0].response.candidates[0].content
    assert.deepEqual(plan.parts[0].functionCall, handoff)
    if (planner === high) {
      const sent = magpie.at(-1)
      assert.equal(plan.parts[0].thoughtSignature, PLACEHOLDER_SIGNATURE)
      assert.equal(sent.body.generationConfig.thinkingConfig.thinkingLevel, 'high')
      assert.equal(sent.headers['x-magpie-session'], 'agy-' + sessionId)
    } else assert.deepEqual(JSON.parse(google.at(-1).body), first)

    const contents = [...first.request.contents, plan, { role: 'model', parts: [result] }]
    const next = envelope(executor, { sessionId, contents })
    assert.equal((await post(endpoint, next)).status, 200)
    if (executor === googleModel) {
      assert.equal(google.at(-1).auth, 'Bearer GOOGLE-TOKEN')
      assert.deepEqual(JSON.parse(google.at(-1).body), next)
    } else {
      const { headers, body, path } = magpie.at(-1)
      assert.equal(headers.authorization, undefined)
      assert.equal(headers['x-magpie-session'], 'agy-' + sessionId)
      const low = executor.endsWith('-low')
      assert.ok(path.includes(low ? 'acme/gpt-6.2-sol' : 'deepseek/v4-pro'))
      assert.equal(body.generationConfig.thinkingConfig?.thinkingLevel, low ? 'low' : undefined)
      assert.deepEqual(body.contents[1].parts, [{ functionCall: handoff }])
      assert.deepEqual(body.contents[2], { role: 'user', parts: [result] })
    }
  }
})

// As agy's language server was seen to send it (2026-11-29): the stand-in comes back
// re-encoded in standard base64, and the tool results in a "model" content.
test('the history as the language server really sends it reaches magpie fixed', async () => {
  const RE_ENCODED = 'skip/thought/signature/validator'
  const id = `${ID_PREFIX}acme-gpt-6.2-sol-high`
  const first = await post('/v1internal:streamGenerateContent?alt=sse', envelope(id))
  assert.ok((await first.text()).includes(PLACEHOLDER_SIGNATURE), 'the language server is given the stand-in')
  const results = [{ functionResponse: { id: 'c1', name: 'view_file', response: { output: 'x' } } }]
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope(id, {
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'Hello' }, { functionCall: { id: 'c1', name: 'view_file', args: { path: 'a' } }, thoughtSignature: RE_ENCODED }] },
      { role: 'model', parts: results },
    ],
  }))
  assert.equal(response.status, 200)
  await response.text()
  const asked = magpie.at(-1).body
  assert.deepEqual(asked.contents.map(c => c.role), ['user', 'model', 'user'])
  assert.equal(asked.contents[1].parts[1].thoughtSignature, 'REAL-SIG', "the model's own signature, put back")
  assert.deepEqual(asked.contents[2].parts, results, 'the tool results, from the user')
  assert.equal(JSON.stringify(asked).includes(RE_ENCODED), false, 'the re-encoded stand-in never reaches magpie')
})

test('parallel workers and a planner handing off to another model cannot swap tool signatures', async () => {
  const planner = 'magpie-acme-gpt-6.2-sol-high'
  const endpoint = '/v1internal:streamGenerateContent?alt=sse'
  const initial = events(await (await post(endpoint, envelope(planner, { sessionId: 'plan' }))).text())
  const call = initial[1].response.candidates[0].content.parts[1]
  const replay = async (sessionId, model) => {
    const response = await post('/v1internal:generateContent', envelope(model, {
      sessionId, contents: [{ role: 'model', parts: [call] }],
    }))
    assert.equal(response.status, 200)
  }
  const start = magpie.length
  await Promise.all([replay('worker', planner), replay('plan', 'magpie-deepseek-v4-pro'), replay('plan', 'magpie-acme-gpt-6.2-sol-low')])
  const calls = magpie.slice(start)
  assert.equal(calls.length, 3)
  for (const { headers, path, body } of calls) {
    const same = headers['x-magpie-session'] === 'agy-plan' && path.includes('acme/gpt-6.2-sol')
    assert.equal(body.contents[0].parts[0].thoughtSignature, same ? 'REAL-SIG' : undefined)
  }
})

test('a waiting successor reads the last model bindings and tool signatures after taking over', async t => {
  const dataDir = path.join(dir, 'takeover')
  const file = path.join(dir, 'takeover-state.json')
  const before = { gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: [{ id: 'acme/model_a' }] }
  const start = () => createProxy({ stateFile: file, dataDir, googleTransport: createGoogleTransport({ origin: googleUrl }) })
  const first = start()
  const next = start()
  t.after(() => next.close())
  const ask = (port, method, body) => request('http://127.0.0.1:' + port + '/v1internal:' + method, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const id = 'magpie-acme-model-a'
  let call, number
  try {
    fs.writeFileSync(file, JSON.stringify(before))
    const { port } = await first.listen(0)
    number = (await (await ask(port, 'fetchAvailableModels', {})).json()).models[id].model
    const reply = await ask(port, 'streamGenerateContent?alt=sse', envelope(id))
    call = events(await reply.text())[1].response.candidates[0].content.parts[1]
  } finally {
    await first.close()
  }
  fs.writeFileSync(file, JSON.stringify({ ...before, models: [{ id: 'acme/model-a' }, ...before.models] }))
  const { port } = await next.listen(0)
  const cat = await (await ask(port, 'fetchAvailableModels', {})).json()
  assert.equal(cat.models[id].model, number)
  assert.equal(cat.models[id].tagDescription, 'magpie · acme/model_a')
  await ask(port, 'generateContent', envelope(id, { contents: [{ role: 'model', parts: [call] }] }))
  assert.equal(magpie.at(-1).body.contents[0].parts[0].thoughtSignature, 'REAL-SIG')
})

test('a model without levels runs at its own default, unasked', async () => {
  const response = await post('/v1internal:generateContent', envelope('magpie-deepseek-v4-pro'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.response.candidates[0].content.parts[0].text, 'whole')
  const asked = magpie.at(-1)
  assert.equal(asked.path, '/v1beta/models/deepseek/v4-pro:generateContent')
  assert.deepEqual(asked.body.generationConfig, { maxOutputTokens: 100 })
})

test("Google's own models go to Google as they came", async () => {
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('gemini-4-neon-high'))
  assert.equal(response.status, 200)
  assert.match(await response.text(), /from google/)
  const asked = google.at(-1)
  assert.equal(asked.path, '/v1internal:streamGenerateContent?alt=sse')
  assert.equal(asked.auth, 'Bearer GOOGLE-TOKEN')
  assert.deepEqual(JSON.parse(asked.body), envelope('gemini-4-neon-high'))
})

test("magpie's refusal reaches the language server as a status it doesn't retry", async () => {
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-acme-broken-model'))
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.status, 'FAILED_PRECONDITION')
  assert.match(body.error.message, /acme\/broken-model: magpie answered 429: every account is used up/)
})

test('a provider echo of the prompt in an HTTP or stream error stays out of the log', async () => {
  const body = envelope('magpie-acme-broken-model', { contents: [{ role: 'user', parts: [{ text: 'PRIVATE-ECHO' }] }] })
  const response = await post('/v1internal:generateContent', body)
  assert.match((await response.json()).error.message, /PRIVATE-ECHO/, 'the caller still sees the provider error')
  await post('/v1internal:streamGenerateContent?alt=sse', body).catch(() => {})
  assert.ok(logs.some(line => line.includes('stream broke off')))
  assert.ok(logs.some(line => line.includes('magpie answered 400')))
  assert.doesNotMatch(logs.join('\n'), /PRIVATE-ECHO/)
})

test('other Cloud Code calls pass through', async () => {
  const response = await post('/v1internal:loadCodeAssist', { metadata: {} })
  assert.deepEqual(await response.json(), { ok: 'google' })
  const health = await (await request(base + '/__agy-native/health')).json()
  assert.equal(health.name, 'magpie-agy-native')
  assert.equal(health.connected, true)
  assert.equal(health.models, 3)
})

test('the first Google usage post matches the desktop agent and the gateway schema', async () => {
  const response = await post('/v1internal:generateContent', {
    ...envelope('gemini-4-carbon-high'), requestType: 'custom_agent', requestId: 'custom/1',
  })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), googleReply)
  await waitFor(() => reports.some(entry => entry.body.rid === 'custom/1'))
  const entries = reports.filter(entry => entry.body.rid === 'custom/1')
  assert.equal(entries.length, 1)
  const [{ method, headers, body }] = entries
  assert.equal(method, 'POST')
  assert.equal(headers.authorization, undefined)
  assert.equal(headers['user-agent'], NAME + '/' + VERSION)
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers['sec-fetch-mode'], undefined)
  assert.equal(headers['x-magpie-session'], undefined)
  assert.equal(new Date(body.t).toISOString(), body.t)
  assert.ok(Number.isInteger(body.ms) && body.ms >= 0)
  assert.deepEqual(body, {
    t: body.t, ms: body.ms, status: 200, rid: 'custom/1', agent: 'antigravity',
    provider: 'google', model: 'gemini-4-carbon', effort: 'high', req: 'gemini-4-carbon-high',
    in: 8, cache_read: 4, out: 5, reasoning: 2,
  })
  assert.ok(logs.some(line => line.includes('custom_agent gemini-4-carbon-high → Google')))
})

test('a CLI stream reports one cumulative count under agy, including thoughts just once', async () => {
  const response = await post('/v1internal:streamGenerateContent?alt=sse', {
    ...envelope('gemini-4-carbon-low'), requestType: 'web_search', requestId: 'search/1',
  }, { 'user-agent': 'antigravity/cli/1.6.0' })
  assert.equal(await response.text(), googleStream)
  const matches = () => reports.filter(entry => entry.body.rid === 'search/1')
  await waitFor(() => matches().length)
  assert.equal(matches().length, 1)
  const { body } = matches()[0]
  assert.equal(body.agent, 'agy')
  assert.ok(!('session' in body))
  assert.equal(body.req, 'gemini-4-carbon-low')
  assert.equal(body.effort, 'low')
  assert.deepEqual([body.in, body.cache_read, body.out, body.reasoning], [8, 4, 5, 2])
})

test('a checkpoint without a request id has a stable rid and keeps a model without a level', async () => {
  const start = reports.length
  const checkpoint = { ...envelope('gemini-3-flash'), requestType: 'checkpoint', requestId: undefined }
  for (const value of [checkpoint, checkpoint, { ...checkpoint, request: { contents: [] } }]) {
    const count = reports.length
    await post('/v1internal:generateContent', value)
    await waitFor(() => reports.length > count)
  }
  const [first, repeated, other] = reports.slice(start).map(entry => entry.body)
  assert.equal(first.req, 'gemini-3-flash')
  assert.equal(first.model, 'gemini-3-flash')
  assert.equal(first.effort, undefined)
  assert.ok(first.rid)
  assert.equal(first.rid, repeated.rid)
  assert.notEqual(first.rid, other.rid)
})

test('non-loopback gateways keep their own authentication for generation and usage', () => {
  const remote = { enabled: true, gatewayUrl: 'https://magpie.example:3425', gatewayKey: 'test-key' }
  assert.deepEqual(magpieHeaders(remote), {
    'content-type': 'application/json', 'user-agent': NAME + '/' + VERSION, authorization: 'Bearer test-key',
  })
  assert.throws(() => magpieHeaders({ ...remote, gatewayKey: '' }), /unavailable/)
  assert.throws(() => magpieHeaders({ ...remote, enabled: false }), /unavailable/)
})

test('a previous local config still works without sending its saved key to either gateway route', async () => {
  writeState({ enabled: true, gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: MODELS })
  try {
    assert.equal((await post('/v1internal:generateContent', envelope('magpie-deepseek-v4-pro'))).status, 200)
    const rid = 'previous-config'
    await post('/v1internal:generateContent', { ...envelope('gemini-4-carbon-high'), requestId: rid })
    const report = () => reports.find(entry => entry.body.rid === rid)
    await waitFor(report)
    for (const entry of [magpie.at(-1), report()]) {
      assert.equal(entry.headers.authorization, undefined)
      assert.equal(entry.headers['user-agent'], NAME + '/' + VERSION)
    }
  } finally {
    writeState({ enabled: true, gatewayUrl: magpieUrl, models: MODELS })
  }
})

test('no reporting for gateway models, other RPCs, missing usage or a disabled row', async () => {
  const start = reports.length
  await post('/v1internal:generateContent', envelope('magpie-deepseek-v4-pro'))
  await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-acme-gpt-6.2-sol-high'))
  await post('/v1internal:fetchUserInfo', envelope('gemini-4-carbon-high'))
  await post('/v1internal:streamGenerateContent?alt=sse', envelope('gemini-4-neon-high'))
  writeState({ enabled: false, gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: MODELS })
  try {
    assert.equal(await (await post('/v1internal:generateContent', envelope('gemini-4-carbon-high'))).text(), googleReply)
  } finally {
    writeState({ enabled: true, gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: MODELS })
  }
  await post('/v1internal:generateContent', { ...envelope('gemini-4-carbon-high'), requestId: 'control' })
  await waitFor(() => reports.some(entry => entry.body.rid === 'control'))
  assert.deepEqual(reports.slice(start).map(entry => entry.body.rid), ['control'])
})

test('Google finishes before the usage post and a failure only logs its status', async () => {
  const response = await post('/v1internal:generateContent', { ...envelope('gemini-4-carbon-high'), requestId: 'failure' })
  assert.equal(await response.text(), googleReply)
  await waitFor(() => failReport)
  failReport()
  await waitFor(() => logs.some(line => /warn .*usage.*503/.test(line)))
  assert.doesNotMatch(logs.join('\n'), /PRIVATE-|GOOGLE-TOKEN|agent-key/)
  assert.equal(reports.filter(entry => entry.body.rid === 'failure').length, 1)
})

test('an older gateway refusing req gets the same rid without it on retry and no more rejected fields', async () => {
  const start = reports.length
  for (const rid of ['legacy/1', 'legacy/2']) {
    await post('/v1internal:generateContent', { ...envelope('gemini-4-carbon-high'), requestId: rid })
    await waitFor(() => reports.some(entry => entry.body.rid === rid && !entry.body.req))
  }
  const [initial, ...accepted] = reports.slice(start).map(entry => entry.body)
  assert.equal(initial.req, 'gemini-4-carbon-high')
  assert.deepEqual(initial, { ...accepted[0], req: initial.req })
  assert.deepEqual(accepted.map(row => row.rid), ['legacy/1', 'legacy/2'])
  for (const row of accepted) {
    assert.ok(!('req' in row))
    assert.ok(!('session' in row))
    assert.equal(row.agent, 'antigravity')
    assert.equal(row.model, 'gemini-4-carbon')
    assert.equal(row.effort, 'high')
    assert.equal(row.out, 5)
    assert.ok(!('cost' in row))
  }
})

test('an entry magpie no longer offers is refused, not sent to Google', async () => {
  const before = google.length
  const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-gone-model'))
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /no longer offers/)
  assert.equal(google.length, before)
})

test('switched off in magpie: the catalogue is Google’s alone, and magpie entries are refused', async () => {
  writeState({})
  try {
    const catalogue = await (await post('/v1internal:fetchAvailableModels', {})).json()
    assert.deepEqual(catalogue, CATALOGUE)
    assert.deepEqual(await (await post('/v1internal:listExperiments', {})).json(), EXPERIMENTS)
    const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-deepseek-v4-pro'))
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /switched off in magpie/)
  } finally {
    writeState({ enabled: true, gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: MODELS })
  }
})

test('magpie down: a clear error, Google still reachable', async () => {
  writeState({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: MODELS })
  try {
    const response = await post('/v1internal:streamGenerateContent?alt=sse', envelope('magpie-deepseek-v4-pro'))
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /magpie is not reachable/)
    const google = await post('/v1internal:loadCodeAssist', {})
    assert.equal(google.status, 200)
  } finally {
    writeState({ enabled: true, gatewayUrl: magpieUrl, gatewayKey: 'agent-key', models: MODELS })
  }
})

test('the exit route needs the token', async () => {
  for (const headers of [{}, { 'x-agy-native-token': 'wrong' }, { 'x-agy-native-token': 'secreT' }]) {
    const response = await request(base + '/__agy-native/exit', { method: 'POST', headers })
    assert.equal(response.status, 403, JSON.stringify(headers))
  }
})

// What a request is refused for; test/callers.test.mjs sends each through the endpoint.
test('callerRefusal names what gives a web page away', () => {
  const generate = '/v1internal:streamGenerateContent'
  const at = { port: 47390, pathname: generate }
  const json = { 'content-type': 'application/json' }
  for (const host of ['127.0.0.1:47390', 'localhost:47390', 'LOCALHOST:47390', ' 127.0.0.1:47390 '])
    assert.equal(callerRefusal({ host, ...json }, at), undefined, host)
  for (const host of ['127.0.0.1', '127.0.0.1:1', 'localhost:47391', '[::1]:47390', 'x.localhost:47390', 'evil.example:47390', '127.0.0.1.nip.io:47390', 'localhost.:47390'])
    assert.equal(callerRefusal({ host, ...json }, at), 'Host', host)
  assert.equal(callerRefusal(json, at), 'Host')
  assert.equal(callerRefusal({ host: '127.0.0.1:47390' }), 'Host', 'no port given: nothing passes')
  const loopback = { host: '127.0.0.1:47390', ...json }
  assert.equal(callerRefusal({ ...loopback, origin: 'null' }, at), 'Origin')
  assert.equal(callerRefusal({ ...loopback, origin: 'http://127.0.0.1:47390' }, at), 'Origin')
  assert.equal(callerRefusal({ ...loopback, 'sec-fetch-site': 'cross-site' }, at), 'Sec-Fetch-Site')
  // what Node's own fetch adds, and what every browser sends
  assert.equal(callerRefusal({ ...loopback, 'sec-fetch-mode': 'cors' }, at), 'Sec-Fetch-Mode')
  assert.equal(callerRefusal({ ...loopback, 'sec-fetch-dest': 'empty' }, at), 'Sec-Fetch-Dest')
  // a generation has to be JSON: a browser posts text/plain, a form or no type without asking first
  assert.equal(callerRefusal({ ...loopback, 'content-type': 'application/json; charset=utf-8' }, at), undefined)
  assert.equal(callerRefusal({ ...loopback, 'content-type': 'Application/JSON' }, at), undefined)
  assert.equal(callerRefusal({ ...loopback, 'content-type': 'text/plain' }, at), 'Content-Type')
  assert.equal(callerRefusal({ host: '127.0.0.1:47390' }, at), 'Content-Type')
  assert.equal(callerRefusal({ host: '127.0.0.1:47390' }, { port: 47390, pathname: '/v1internal:generateContent' }), 'Content-Type')
  assert.equal(callerRefusal({ host: '127.0.0.1:47390' }, { port: 47390, pathname: '/__agy-native/health' }), undefined, "the plugin's own health check")
})

test('the catalogue and role lines are written when they change, not at every fetch', async () => {
  const lines = []
  const quiet = createProxy({
    stateFile, dataDir: path.join(dir, 'data-log'), googleTransport: createGoogleTransport({ origin: googleUrl }),
    log: (level, message) => lines.push(`${level} ${message}`),
  })
  const { port } = await quiet.listen(0)
  try {
    const ask = pathname => request(`http://127.0.0.1:${port}${pathname}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }).then(r => r.text())
    for (let i = 0; i < 3; i++) {
      await ask('/v1internal:fetchAvailableModels')
      await ask('/v1internal:listExperiments')
    }
    assert.equal(lines.filter(l => l.includes('catalogue:')).length, 1)
    assert.equal(lines.filter(l => l.includes('Orchestrator roles')).length, 1)
  } finally {
    await quiet.close()
  }
})

// The log says which model each turn went to and how it went: never what was asked or
// answered, nor the Google token or magpie's key (README, Privacy).
test('no prompt, reply, Google token or gateway key reaches the log', async () => {
  const lines = []
  const logged = createProxy({
    stateFile, dataDir: path.join(dir, 'data-private'), googleTransport: createGoogleTransport({ origin: googleUrl }), token: 'secret',
    log: (level, message) => lines.push(`${level} ${message}`),
  })
  const { port } = await logged.listen(0)
  try {
    const prompt = 'PROMPT-7f3a9c'
    const ask = (pathname, body) => request(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer GOOGLE-TOKEN-5e1d' }, body: JSON.stringify(body),
    }).then(r => r.text())
    for (const model of [`${ID_PREFIX}acme-gpt-6.2-sol-high`, `${ID_PREFIX}acme-broken-model`, 'gemini-4-neon-high']) {
      await ask('/v1internal:streamGenerateContent?alt=sse', envelope(model, { contents: [{ role: 'user', parts: [{ text: prompt }] }] }))
    }
    await ask('/v1internal:fetchAvailableModels', {})
    await ask('/v1internal:listExperiments', {})
    const log = lines.join('\n')
    assert.match(log, /→ acme\/gpt-6\.2-sol @high/, 'the model a turn went to is logged')
    for (const secret of [prompt, 'GOOGLE-TOKEN-5e1d', 'agent-key', 'REAL-SIG', 'view_file']) {
      assert.ok(!log.includes(secret), `${secret} in the log:\n${log}`)
    }
  } finally {
    await logged.close()
  }
})
