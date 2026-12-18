// Requests use synthetic tokens and an isolated transport. No live credentials.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createProxy } from '../lib/proxy.mjs'
import { createGoogleTransport } from '../lib/google-transport.mjs'
import { optionsOf, optionsKey, DEFAULT_UPSTREAM, HEALTH_PATH } from '../lib/paths.mjs'
import { proxyFrom, send } from '../lib/upstream.mjs'
import { request } from './request.mjs'
import { tempDir } from './tempdir.mjs'

const secret = 'SYNTHETIC-VALUE'
const headers = { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }
const url = '/v1internal:loadCodeAssist'

async function endpoint(t, options, send, state = {}) {
  const dataDir = tempDir('agy-native-private-')
  const stateFile = path.join(dataDir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify(state))
  const logs = []
  const proxy = createProxy({ stateFile, dataDir, options, token: 'test-control', log: (_, msg) => logs.push(msg), googleTransport: { send } })
  const { port } = await proxy.listen(0)
  t.after(() => proxy.close())
  const ask = (path, init) => request('http://127.0.0.1:' + port + path, init)
  return { logs, ask, proxy }
}

test('login headers go only to approved Google origins, without local control headers', async t => {
  for (const upstream of [DEFAULT_UPSTREAM, 'https://cloudcode-pa.googleapis.com/']) {
    let sent
    const { ask } = await endpoint(t, { upstream }, async req => {
      sent = Object.fromEntries(req.headers.map(h => [h.name.toLowerCase(), h.value]))
      return { status: 204, headers: [] }
    })
    const res = await ask(url, { headers: { ...headers, 'x-agy-native-token': 'control', 'proxy-authorization': 'local' } })
    assert.equal(res.status, 204)
    assert.equal(sent.authorization, headers.authorization)
    assert.equal(sent['x-agy-native-token'], undefined)
    assert.equal(sent['proxy-authorization'], undefined)
  }
  for (const upstream of ['https://cloudcode-pa.googleapis.com.example', 'http://cloudcode-pa.googleapis.com',
    'https://user:' + secret + '@cloudcode-pa.googleapis.com', DEFAULT_UPSTREAM + '?key=' + secret,
    'http://127.0.0.1:1', 'http://localhost:8752', 'http://[::1]:1234']) {
    let called = false
    const { ask, logs } = await endpoint(t, { upstream }, () => { called = true })
    const result = await ask(url, { headers })
    assert.equal(result.status, 502)
    assert.equal(called, false)
    for (const text of [await result.text(), await (await ask(HEALTH_PATH)).text(), logs.join(' ')]) assert.ok(!text.includes(secret))
  }
})

test('diagnostics keep proxy credentials, raw transport failures and query strings private', async t => {
  const options = { proxy: 'http://person:' + secret + '@proxy.invalid:3128' }
  const { ask, logs } = await endpoint(t, options, async () => { throw new Error('bad proxy ' + secret) })
  const health = await (await ask(HEALTH_PATH)).json()
  assert.equal(health.optionsKey, optionsKey(optionsOf(options), 'test-control'))
  assert.notEqual(health.optionsKey, optionsKey(optionsOf(options), 'other-control'))
  assert.notEqual(health.optionsKey, optionsKey(optionsOf({ proxy: options.proxy + 'x' }), 'test-control'))
  const response = await ask(url + '?key=' + secret, { headers })
  assert.equal(response.status, 502)
  for (const text of [JSON.stringify(health), logs.join(' '), await response.text()]) {
    assert.doesNotMatch(text, /SYNTHETIC-VALUE|proxy\.invalid|person|test-control/)
  }
})

test('invalid proxies never silently select a direct connection or launch a helper', async () => {
  assert.equal(proxyFrom('', {}), undefined)
  for (const value of ['socks://example:' + secret + '@proxy.invalid', 'http://', 'http://u:p@proxy.invalid/' + secret,
    'http://proxy.invalid:0', 'http://proxy.invalid/?token=' + secret, 'http://proxy.invalid\0' + secret]) {
    assert.equal(proxyFrom(value, {}), null)
    const logs = []
    let started = false
    const transport = createGoogleTransport({ origin: DEFAULT_UPSTREAM, proxy: value, log: (_, msg) => logs.push(msg), spawnProcess: () => { started = true } })
    try {
      await assert.rejects(transport.send({}), { code: 'AGY_INVALID_PROXY' })
      assert.equal(transport.kind, 'invalid-proxy')
      assert.equal(started, false)
      assert.ok(!logs.join(' ').includes(secret))
    } finally { await transport.close() }
  }
})

test('magpie calls stay direct even when the Google fallback uses a proxy', async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_, init) => { calls.push(init); return new Response('{}') }
  const proxy = 'http://proxy.invalid:8123/'
  const bun = typeof globalThis.Bun !== 'undefined'
  const transport = createGoogleTransport({
    origin: DEFAULT_UPSTREAM, proxy: bun ? proxy : '', spawnProcess: () => { throw new Error('missing helper') },
  })
  try {
    await transport.send({ pathAndQuery: url })
    await send('https://127.0.0.1:9/v1/models')
    assert.equal(transport.kind, 'bun-fallback')
    assert.equal(calls[0].proxy, bun ? proxy : undefined)
    assert.equal(calls[1].proxy, bun ? false : undefined)
    assert.equal(calls[1].dispatcher, undefined)
    assert.ok(calls.every(call => call.redirect === 'manual'))
  } finally {
    globalThis.fetch = original
    await transport.close()
  }
})

test('an authenticated-only local gateway gets no legacy key or retry and a clear error', async t => {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.headers)
    req.resume()
    res.writeHead(401)
    res.end('rejected ' + secret)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const state = { gatewayUrl: 'http://127.0.0.1:' + server.address().port, gatewayKey: secret, models: [{ id: 'test/one' }] }
  const { logs, ask, proxy } = await endpoint(t, {}, () => assert.fail('unexpected Google call'), state)
  const reply = await ask('/v1internal:generateContent', {
    headers, method: 'POST', body: JSON.stringify({ model: 'magpie-test-one', request: { contents: [] } }),
  })
  assert.equal(reply.status, 400)
  assert.match((await reply.json()).error.message, /local authentication/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].authorization, undefined)
  assert.equal(proxy.current().state.gatewayKey, undefined)
  assert.ok(!logs.join(' ').includes(secret))
})
