// Google leaves through the real Go binary: the TLS/HTTP stack, rather than Bun fetch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { createGoTransport, nativeBinary } from '../lib/go-transport.mjs'
import { createGoogleTransport } from '../lib/google-transport.mjs'

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const available = fs.existsSync(nativeBinary())

test('Go gets only its own environment and reads proxy authentication from the startup pipe', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  let authorization
  const server = http.createServer((req, res) => {
    authorization = req.headers['proxy-authorization']
    res.end('proxied')
  })
  const port = await listen(server)
  const proxy = `http://example:TEST-ONLY@127.0.0.1:${port}`
  const env = new Proxy({ HTTPS_PROXY: proxy, NO_PROXY: 'direct.invalid', API_KEY: 'unrelated', AGY_NATIVE_DATA: 'unrelated' }, {
    ownKeys() { throw new Error('the environment must not be enumerated') },
  })
  let launch
  const transport = createGoTransport({
    origin: 'http://upstream.invalid', env, proxy,
    spawnProcess: (file, args, options) => {
      // Capture the selected variables before Node adds runtime-specific entries.
      launch = { args, env: { ...options.env }, stderr: options.stdio[2] }
      return spawn(file, args, options)
    },
  })
  t.after(async () => {
    await transport.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const response = await transport.send({ pathAndQuery: '/via-proxy' })
  assert.deepEqual(launch, { args: [], env: { NO_PROXY: 'direct.invalid' }, stderr: 'ignore' })
  assert.equal(await response.text(), 'proxied')
  assert.equal(authorization, 'Basic ' + Buffer.from('example:TEST-ONLY').toString('base64'))
})

test('a rejected proxy never becomes a direct connection or appears in an error', { skip: !available && 'run scripts/build-native.mjs first' }, async () => {
  const logs = []
  const transport = createGoTransport({
    origin: 'http://upstream.invalid', proxy: 'socks://example:TEST-ONLY@proxy.invalid', env: {},
    log: (_level, message) => logs.push(message),
  })
  await assert.rejects(transport.start(), { code: 'AGY_INVALID_PROXY', message: 'invalid HTTP proxy' })
  await transport.close()
  assert.equal(transport.running, false)
  assert.doesNotMatch(logs.join(' '), /example|TEST-ONLY|proxy\.invalid/)
})

test('a spawn error does not expose environment details or credentials', async () => {
  const transport = createGoTransport({
    origin: 'https://upstream.invalid', env: {}, executable: 'forwarder',
    spawnProcess: () => { throw new Error('example:TEST-ONLY@proxy.invalid') },
  })
  await assert.rejects(transport.start(), { message: 'Go forwarder could not start' })
  await transport.close()
})

test('Go forwarder preserves metadata, sends no fetch headers, reuses a connection and streams', { skip: !available && 'run scripts/build-native.mjs first', timeout: 15000 }, async t => {
  const seen = []
  let release
  const server = http.createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    seen.push({ headers: req.rawHeaders, body, socket: req.socket.remotePort })
    if (req.url.startsWith('/stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
      const gzip = zlib.createGzip()
      gzip.pipe(res)
      gzip.write('first')
      gzip.flush(() => {
        release = () => gzip.end('-second')
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'ignored' })
    res.end('{"ok":true}')
  })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  t.after(async () => {
    release?.()
    await transport.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const first = await transport.send({
    pathAndQuery: '/one',
    headers: [
      { name: 'User-Agent', value: 'antigravity-test' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Authorization', value: 'Bearer TEST-ONLY' },
      { name: 'Accept-Encoding', value: 'gzip' },
    ],
    body: Buffer.from('{"one":1}'),
  })
  assert.equal(first.status, 200)
  assert.equal(await first.text(), '{"ok":true}')
  const second = await transport.send({ pathAndQuery: '/two', headers: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{}') })
  assert.equal(await second.text(), '{"ok":true}')
  assert.equal(seen[0].socket, seen[1].socket)
  assert.equal(seen[0].body, '{"one":1}')
  const names = seen[0].headers.filter((_, index) => index % 2 === 0).map(name => name.toLowerCase())
  for (const forbidden of ['accept', 'accept-language', 'sec-fetch-mode', 'connection']) assert.ok(!names.includes(forbidden), forbidden)
  for (const wanted of ['user-agent', 'content-type', 'authorization', 'accept-encoding', 'content-length', 'host']) assert.ok(names.includes(wanted), wanted)
  const streamed = await transport.send({ pathAndQuery: '/stream', headers: [{ name: 'Accept-Encoding', value: 'gzip' }] })
  const firstChunk = await streamed.body.next()
  assert.equal(Buffer.from(firstChunk.value).toString(), 'first')
  release()
  let rest = ''
  for await (const chunk of { [Symbol.asyncIterator]: () => streamed.body }) rest += Buffer.from(chunk)
  assert.equal(rest, '-second')
})

test('cancellation reaches the Go request', { skip: !available && 'run scripts/build-native.mjs first', timeout: 10000 }, async t => {
  let cancelled
  const cancelledRequest = new Promise(resolve => { cancelled = resolve })
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('one')
    res.on('close', cancelled)
  })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  t.after(async () => {
    await transport.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const response = await transport.send({ pathAndQuery: '/hold' })
  const first = await response.body.next()
  assert.equal(Buffer.from(first.value).toString(), 'one')
  const controller = new AbortController()
  // A new stream is aborted after its first chunk arrives.
  const second = await transport.send({ pathAndQuery: '/hold', signal: controller.signal })
  await second.body.next()
  controller.abort()
  await assert.rejects(second.body.next(), /aborted/)
  await cancelledRequest
})

test('an upstream error rejects its caller instead of escaping a pipe callback', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  const transport = createGoTransport({ origin: 'http://127.0.0.1:1', env: {} })
  t.after(() => transport.close())
  await assert.rejects(transport.send({ pathAndQuery: '/unreachable', body: Buffer.from('{}') }), /connection refused|connectex/)
})

test('a dispatched request is failed after a crash, never replayed', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  let calls = 0
  let child
  let received
  const dispatched = new Promise(resolve => { received = resolve })
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    received()
    calls++
    // Remain open while the helper is deliberately stopped.
  })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, spawnProcess: (...args) => (child = spawn(...args)) })
  // The process's exit status must reach the caller; no fallback is hidden here.
  const pending = transport.send({ pathAndQuery: '/', body: Buffer.from('{}') }).catch(error => error)
  await dispatched
  child.kill()
  assert.match((await pending).message, /exited/)
  assert.equal(calls, 1)
  await transport.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('the missing binary is a logged Bun fallback, and never dispatched to Go', async t => {
  const logs = []
  let served = 0
  let clientHeader
  const server = http.createServer(async (req, res) => { for await (const _ of req) {}; clientHeader = req.headers['x-test-client']; served++; res.end('{}') })
  const port = await listen(server)
  const transport = createGoogleTransport({ origin: `http://127.0.0.1:${port}`, executable: '/missing/go-forwarder', env: { HTTP_PROXY: 'http://127.0.0.1:1' }, log: (level, message) => logs.push(message) })
  await transport.start()
  assert.equal(transport.kind, 'bun-fallback')
  const response = await transport.send({ pathAndQuery: '/', headers: [{ name: 'X-Test-Client', value: 'antigravity-test' }], body: Buffer.from('{}') })
  assert.equal(await response.text(), '{}')
  assert.equal(served, 1)
  assert.equal(clientHeader, 'antigravity-test')
  for (const method of ['GET', 'HEAD']) {
    const reply = await transport.send({ method, pathAndQuery: '/', body: Buffer.alloc(0) })
    assert.equal(reply.status, 200)
    assert.equal(await reply.text(), method === 'HEAD' ? '' : '{}')
  }
  assert.equal(served, 3)
  assert.ok(logs.some(line => line.includes('using Bun fetch')))
  await transport.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('a body too large for the private frame fails locally and leaves the helper usable', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  const server = http.createServer(async (req, res) => { for await (const _ of req) {}; res.end('{}') })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  t.after(async () => {
    await transport.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  await assert.rejects(transport.send({ pathAndQuery: '/too-big', body: Buffer.alloc(96 * 1024 * 1024) }), /exceeds the Go forwarding limit/)
  const response = await transport.send({ pathAndQuery: '/still-working', body: Buffer.from('{}') })
  assert.equal(await response.text(), '{}')
})

test('a close does not allow a later start, and return wakes a pending body reader', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  const server = http.createServer(async (req, res) => { for await (const _ of req) {}; res.writeHead(200); res.flushHeaders() })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  const response = await transport.send({ pathAndQuery: '/', body: Buffer.alloc(0) })
  const pending = response.body.next()
  await response.body.return()
  assert.equal((await pending).done, true)
  await transport.close()
  await assert.rejects(transport.start(), /closing/)
  assert.equal(transport.running, false)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('a reused connection does not replay empty or non-empty idempotent POST', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  let hits = 0
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url === '/warm') { res.end('ok'); return }
    hits++
    if (hits === 1) { req.socket.destroy(); return }
    res.end('unexpected replay')
  })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  await (await transport.send({ pathAndQuery: '/warm', body: Buffer.alloc(0) })).text()
  await assert.rejects(transport.send({ pathAndQuery: '/once', body: Buffer.from('{}'), headers: [{ name: 'Idempotency-Key', value: 'test-only' }] }))
  assert.equal(hits, 1)
  await transport.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('HEAD and 304 carry gzip metadata without trying to decode an absent body', { skip: !available && 'run scripts/build-native.mjs first', timeout: 5000 }, async t => {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(req.method === 'HEAD' ? 200 : 304, { 'content-encoding': 'gzip' })
    res.end()
  })
  const port = await listen(server)
  const transport = createGoTransport({ origin: `http://127.0.0.1:${port}`, env: {} })
  const head = await transport.send({ method: 'HEAD', pathAndQuery: '/' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  const cached = await transport.send({ method: 'GET', pathAndQuery: '/' })
  assert.equal(cached.status, 304)
  assert.equal(await cached.text(), '')
  await transport.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('a crashed helper recovers new requests without replaying the old one', { skip: !available && 'run scripts/build-native.mjs first', timeout: 8000 }, async t => {
  const children = []
  let calls = 0
  let received
  const dispatched = new Promise(resolve => { received = resolve })
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    calls++
    if (calls === 1) { received(); return }
    res.end('{}')
  })
  const port = await listen(server)
  const transport = createGoogleTransport({ origin: `http://127.0.0.1:${port}`, env: {}, spawnProcess: (...args) => { const child = spawn(...args); children.push(child); return child } })
  const pending = transport.send({ pathAndQuery: '/old', body: Buffer.from('{}') }).catch(error => error)
  await dispatched
  assert.equal(calls, 1)
  children[0].kill()
  assert.match((await pending).message, /exited/)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(transport.kind, 'go-crashed')
  const response = await transport.send({ pathAndQuery: '/new', body: Buffer.from('{}') })
  assert.equal(await response.text(), '{}')
  assert.equal(calls, 2)
  assert.ok(children.length >= 2)
  await transport.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

test('close completes after a spawn failure and never selects a live fallback afterwards', async () => {
  const transport = createGoogleTransport({ origin: 'http://127.0.0.1:1', executable: '/definitely/not/a/go-forwarder' })
  await transport.close()
  await assert.rejects(transport.start(), /closed/)
})

test('a missing helper is reported, without pretending the fingerprint changed', async () => {
  const transport = createGoTransport({ origin: 'http://127.0.0.1:9', executable: '/definitely/not/a/go-forwarder' })
  await assert.rejects(transport.start())
  await transport.close()
})
