// Who may use the endpoint: Antigravity's language server and agy on this computer,
// and no web page. Each case goes through a real endpoint between stand-ins for
// Google's Cloud Code and magpie's gateway. Only synthetic headers are used.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createGoogleTransport } from '../lib/google-transport.mjs'
import { createProxy } from '../lib/proxy.mjs'
import { tempDir } from './tempdir.mjs'

const google = []
const magpie = []
const lines = []
let googleServer, magpieServer, proxy, port

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

// A request with exactly these headers (Host included); node:http adds only
// Connection, and Content-Length for a body.
function send(pathname, headers, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

const GENERATE = '/v1internal:streamGenerateContent?alt=sse'
const TURN = JSON.stringify({
  model: 'magpie-acme-model-a', project: 'projects/p', requestType: 'agent',
  request: { contents: [{ role: 'user', parts: [{ text: 'spend the key' }] }] },
})
// What agy 1.5.20 sent, header for header (2026-12-01, through a recording port).
const AGY = () => ({
  host: `127.0.0.1:${port}`,
  'user-agent': 'antigravity/cli/1.5.20 (aidev_client; os_type=darwin; arch=arm64; auth_method=consumer)',
  authorization: 'Bearer GOOGLE-TOKEN',
  'content-type': 'application/json',
  'accept-encoding': 'gzip',
})

before(async () => {
  googleServer = http.createServer(async (req, res) => {
    google.push({ path: req.url, body: await bodyOf(req) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":"google"}')
  })
  magpieServer = http.createServer(async (req, res) => {
    magpie.push({ path: req.url, auth: req.headers.authorization, body: await bodyOf(req) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"the answer"}]},"finishReason":"STOP"}]}\n\n')
  })
  const googleUrl = `http://127.0.0.1:${await listen(googleServer)}`
  const magpieUrl = `http://127.0.0.1:${await listen(magpieServer)}`
  const dir = tempDir('agy-native-callers-')
  const stateFile = path.join(dir, 'agy-native.json')
  fs.writeFileSync(stateFile, JSON.stringify({
    enabled: true, gatewayUrl: magpieUrl, gatewayKey: 'mg-SECRETKEY',
    models: [{ id: 'acme/model-a', name: 'Model A', context: 200000, output: 8192, efforts: [] }],
  }))
  proxy = createProxy({ stateFile, dataDir: path.join(dir, 'data'), googleTransport: createGoogleTransport({ origin: googleUrl }), log: (level, message) => lines.push(`${level} ${message}`) })
  port = (await proxy.listen(0)).port
})

after(async () => {
  await proxy.close()
  for (const server of [googleServer, magpieServer]) {
    server.closeAllConnections()
    server.close()
  }
})

// Sends the request, and checks it was refused before anything reached Google or magpie.
async function refused(pathname, headers, body = TURN) {
  const before = { google: google.length, magpie: magpie.length }
  const { status, text } = await send(pathname, headers, body)
  assert.equal(status, 403, `answered ${status}: ${text.slice(0, 200)}`)
  assert.match(JSON.parse(text).error.message, /serves only Antigravity and agy on this computer/)
  assert.doesNotMatch(text, /the answer/)
  assert.deepEqual({ google: google.length, magpie: magpie.length }, before, 'nothing went on')
}

test("agy's own requests are served: a magpie turn by magpie, the rest by Google", async () => {
  const turn = await send(GENERATE, AGY(), TURN)
  assert.equal(turn.status, 200)
  assert.match(turn.text, /the answer/)
  assert.equal(magpie.at(-1).auth, undefined, 'neither the Google token nor the old local key goes to the gateway')
  const poll = await send('/v1internal:loadCodeAssist', AGY(), '{}')
  assert.equal(poll.status, 200)
  assert.equal(google.at(-1).path, '/v1internal:loadCodeAssist')
  const byName = await send('/v1internal:loadCodeAssist', { ...AGY(), host: `localhost:${port}` }, '{}')
  assert.equal(byName.status, 200, 'CLOUD_CODE_URL may name localhost')
})

test("a page's POST that needs no preflight (text/plain, with Origin) is refused", () =>
  refused(GENERATE, { origin: 'https://evil.example', 'content-type': 'text/plain' }))

test('Origin: null is refused, on a magpie turn and on a request for Google', async () => {
  await refused(GENERATE, { ...AGY(), origin: 'null' })
  await refused('/v1internal:loadCodeAssist', { ...AGY(), origin: 'null' }, '{}')
})

test("a page rebound to 127.0.0.1 (its own name as Host) is refused, and reads nothing back", async () => {
  await refused(GENERATE, { ...AGY(), host: `rebind.evil.example:${port}` })
  await refused('/v1internal:loadCodeAssist', { ...AGY(), host: 'evil.example' }, '{}')
})

test('a Host under *.localhost is refused', () => refused(GENERATE, { ...AGY(), host: `x.localhost:${port}` }))

test("a loopback Host that doesn't name the endpoint's port is refused", async () => {
  await refused(GENERATE, { ...AGY(), host: `127.0.0.1:${port + 1}` })
  await refused(GENERATE, { ...AGY(), host: '127.0.0.1' })
})

test('[::1] as Host is refused: the endpoint listens on 127.0.0.1 alone', () =>
  refused(GENERATE, { ...AGY(), host: `[::1]:${port}` }))

test('Sec-Fetch-Site is refused', () => refused(GENERATE, { ...AGY(), 'sec-fetch-site': 'same-origin' }))

test('Sec-Fetch-Mode alone is refused', () => refused(GENERATE, { ...AGY(), 'sec-fetch-mode': 'cors' }))

test('Sec-Fetch-Dest alone is refused', () => refused(GENERATE, { ...AGY(), 'sec-fetch-dest': 'empty' }))

test('a generation sent as text/plain, as a form or with no type is refused', async () => {
  await refused(GENERATE, { ...AGY(), 'content-type': 'text/plain;charset=UTF-8' })
  await refused('/v1internal:generateContent', { ...AGY(), 'content-type': 'application/x-www-form-urlencoded' })
  const { 'content-type': _, ...untyped } = AGY()
  await refused(GENERATE, untyped)
})

test('a refusal logs the offending header once and omits its value', async () => {
  const before = lines.length
  for (let i = 0; i < 3; i++) await refused(GENERATE, { ...AGY(), origin: 'https://again.example/private-' + i })
  assert.equal(lines.slice(before).filter(line => line.includes('refused a request with Origin')).length, 1)
  assert.doesNotMatch(lines.join('\n'), /again\.example|GOOGLE-TOKEN|mg-SECRETKEY/)
})
