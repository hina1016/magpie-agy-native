// The endpoint process in a home of its own, with no supervisor: when magpie switches
// the row off (as it does before removing the plugin), the endpoint takes its own
// shell block out, so no block is left behind once the plugin's files are gone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { blockFor, withBlock } from '../lib/shell.mjs'
import { request } from './request.mjs'
import { tempDir } from './tempdir.mjs'

const DAEMON = fileURLToPath(new URL('../daemon.mjs', import.meta.url))

const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 50))
  }
}

test('switched off with no supervisor left, the endpoint takes its own block out and keeps serving', async t => {
  const home = tempDir('agy-native-daemon-')
  const data = path.join(home, 'data')
  const state = path.join(home, 'agy-native.json')
  fs.mkdirSync(data)
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const port = await freePort()
  fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ port, upstream: 'http://127.0.0.1:9' }))
  const zshrc = path.join(home, '.zshrc')
  fs.writeFileSync(zshrc, withBlock('# mine\n', blockFor('sh', port)))
  // another endpoint's block, on another port, is left alone
  const profile = path.join(home, '.profile')
  const theirs = withBlock('# theirs\n', blockFor('sh', port + 1))
  fs.writeFileSync(profile, theirs)

  // os.homedir() reads USERPROFILE on Windows
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data, AGY_NATIVE_CHECK_MS: '100' }
  const child = spawn(process.execPath, [DAEMON], { env, stdio: 'ignore' })
  t.after(() => child.kill())
  const health = () => request(`http://127.0.0.1:${port}/__agy-native/health`).then(r => r.json()).catch(() => undefined)
  await waitFor(health)

  await new Promise(r => setTimeout(r, 400))
  assert.match(fs.readFileSync(zshrc, 'utf8'), /CLOUD_CODE_URL/, 'the block stays while the row is on')

  fs.writeFileSync(state, '{}')
  if (process.platform === 'win32') {
    await new Promise(r => setTimeout(r, 400))
    assert.match(fs.readFileSync(zshrc, 'utf8'), /CLOUD_CODE_URL/, 'Windows never manages profiles')
  } else await waitFor(() => fs.readFileSync(zshrc, 'utf8') === '# mine\n')
  assert.equal(fs.readFileSync(profile, 'utf8'), theirs)
  const after = await health()
  assert.equal(after.pid, child.pid, 'it still serves the language servers started before')
  assert.equal(after.connected, false)
  await waitFor(async () => (await health())?.googleTransport === 'go')
  assert.equal((await health()).googleTransport, 'go', 'the real daemon uses Go, not a test-only module')
  const log = fs.readFileSync(path.join(data, 'daemon.log'), 'utf8')
  if (process.platform !== 'win32') assert.match(log, /switched off in magpie: CLOUD_CODE_URL block taken out of .*\.zshrc/)
})

test('with magpie gone and nothing using it, the endpoint takes its block out and goes; magpie’s checks or requests keep it', { timeout: 30000 }, async t => {
  const home = tempDir('agy-native-daemon-')
  const data = path.join(home, 'data')
  const state = path.join(home, 'agy-native.json')
  fs.mkdirSync(data)
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  // Hold the generation open until the in-flight check is complete. Once the
  // reply ends, the next idle check is free to retire the endpoint immediately.
  let generation
  const google = http.createServer((req, res) => {
    if (req.url.includes('Generate')) generation = res
    else res.end('{}')
  })
  await new Promise(resolve => google.listen(0, '127.0.0.1', resolve))
  t.after(() => google.close())
  const port = await freePort()
  fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ port, upstream: `http://127.0.0.1:${google.address().port}` }))
  const zshrc = path.join(home, '.zshrc')
  fs.writeFileSync(zshrc, withBlock('# mine\n', blockFor('sh', port)))

  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data,
    AGY_NATIVE_CHECK_MS: '100', AGY_NATIVE_GONE_MS: '300', AGY_NATIVE_RETIRE_MS: '300',
  }
  const child = spawn(process.execPath, [DAEMON], { env, stdio: 'ignore' })
  t.after(() => child.kill())
  let gone = false
  const exited = new Promise(resolve => child.on('exit', code => resolve((gone = true) && code)))
  const ask = (pathname, headers = {}) => request(`http://127.0.0.1:${port}${pathname}`, { headers }).catch(() => undefined)
  const health = () => ask('/__agy-native/health').then(r => r?.json())
  await waitFor(health)
  const keep = async (ms, pathname, headers) => {
    for (const end = Date.now() + ms; Date.now() < end && !gone;) {
      await ask(pathname, headers)
      await new Promise(r => setTimeout(r, 100))
    }
  }

  // magpie's plugin host checks on it
  await keep(1000, '/__agy-native/health', { 'x-agy-native-supervisor': '1' })
  assert.equal((await health())?.pid, child.pid, 'magpie’s checks keep it')
  // magpie gone, a language server still using it
  await keep(1000, '/v1internal:loadCodeAssist')
  assert.equal((await health())?.pid, child.pid, 'requests keep it')
  // and a request in flight for longer than it waits
  const long = request(`http://127.0.0.1:${port}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gemini-3-flash', request: { contents: [] } }),
  })
  try {
    await Promise.race([waitFor(() => generation), long.then(() => assert.fail('generation ended early'))])
    await new Promise(r => setTimeout(r, 600)) // two retirement windows
    const active = await health()
    assert.equal(active?.pid, child.pid, 'a request in flight keeps it')
    assert.equal(active.inFlight, 1)
    assert.match(fs.readFileSync(zshrc, 'utf8'), /CLOUD_CODE_URL/)
  } finally {
    generation?.end('{}')
  }
  assert.equal((await long).status, 200)

  // nothing but the shell block's own checks, which don't count
  const watching = keep(3000, '/__agy-native/health')
  const code = await Promise.race([exited, new Promise(r => setTimeout(r, 5000, 'still running'))])
  await watching
  assert.equal(code, 0)
  if (process.platform === 'win32') assert.match(fs.readFileSync(zshrc, 'utf8'), /CLOUD_CODE_URL/)
  else assert.equal(fs.readFileSync(zshrc, 'utf8'), '# mine\n')
  assert.match(fs.readFileSync(path.join(data, 'daemon.log'), 'utf8'), /stopping: magpie gone for \d+ min, and nothing used the endpoint for \d+ min/)
})

// A computer that sleeps stops every process while the clock goes on. SIGSTOP and
// SIGCONT do the same to the endpoint alone (not on Windows, which has no such signals).
test('time asleep counts neither as magpie gone nor as idle: after a wake the endpoint waits for magpie’s next check', { timeout: 30000, skip: process.platform === 'win32' && 'no SIGSTOP on Windows' }, async t => {
  const home = tempDir('agy-native-daemon-')
  const data = path.join(home, 'data')
  const state = path.join(home, 'agy-native.json')
  fs.mkdirSync(data)
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const port = await freePort()
  fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ port, upstream: 'http://127.0.0.1:9' }))
  const zshrc = path.join(home, '.zshrc')
  fs.writeFileSync(zshrc, withBlock('# mine\n', blockFor('sh', port)))

  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data,
    AGY_NATIVE_CHECK_MS: '100', AGY_NATIVE_GONE_MS: '300', AGY_NATIVE_RETIRE_MS: '300', AGY_NATIVE_SLEEP_MS: '400',
  }
  const child = spawn(process.execPath, [DAEMON], { env, stdio: 'ignore' })
  t.after(() => {
    child.kill('SIGCONT')
    child.kill()
  })
  let gone = false
  const exited = new Promise(resolve => child.on('exit', code => resolve((gone = true) && code)))
  const ask = (pathname, headers = {}) => request(`http://127.0.0.1:${port}${pathname}`, { headers }).catch(() => undefined)
  const health = () => ask('/__agy-native/health').then(r => r?.json())
  const magpieChecks = async ms => {
    for (const end = Date.now() + ms; Date.now() < end && !gone;) {
      await ask('/__agy-native/health', { 'x-agy-native-supervisor': '1' })
      await new Promise(r => setTimeout(r, 100))
    }
  }
  await waitFor(health)
  await magpieChecks(500)

  // asleep for longer than magpie may be gone and the endpoint idle
  child.kill('SIGSTOP')
  await new Promise(r => setTimeout(r, 1500))
  child.kill('SIGCONT')
  await magpieChecks(1000)
  assert.equal(gone, false, 'still there after the wake')
  assert.equal((await health())?.pid, child.pid)
  assert.match(fs.readFileSync(zshrc, 'utf8'), /CLOUD_CODE_URL/, 'its block stays')
  const log = () => fs.readFileSync(path.join(data, 'daemon.log'), 'utf8')
  assert.match(log(), /the computer slept for about \d+ min: that time counts neither as magpie gone nor as idle/)
  assert.doesNotMatch(log(), /stopping/)

  // magpie really gone after the wake: it goes as before
  const code = await Promise.race([exited, new Promise(r => setTimeout(r, 5000, 'still running'))])
  assert.equal(code, 0)
  assert.equal(fs.readFileSync(zshrc, 'utf8'), '# mine\n')
  assert.match(log(), /stopping: magpie gone for \d+ min, and nothing used the endpoint for \d+ min/)
})

test('manual mode never removes an existing block during idle shutdown or switch-off', async t => {
  for (const enabled of [false, true]) {
    const home = tempDir('agy-native-manual-daemon-')
    const data = path.join(home, 'data')
    const state = path.join(home, 'state.json')
    const port = await freePort()
    fs.mkdirSync(data)
    fs.writeFileSync(state, JSON.stringify({ enabled, gatewayUrl: 'http://127.0.0.1:9' }))
    fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ port, shell: 'off' }))
    const profile = path.join(home, '.zshrc')
    const text = withBlock('# user\n', blockFor('sh', port))
    fs.writeFileSync(profile, text)
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
      AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data, AGY_NATIVE_PORT: String(port), AGY_NATIVE_CHECK_MS: '100',
      AGY_NATIVE_GONE_MS: '600', AGY_NATIVE_RETIRE_MS: '600' }
    const child = spawn(process.execPath, [DAEMON], { env, stdio: 'ignore' })
    t.after(() => child.kill())
    const health = () => request('http://127.0.0.1:' + port + '/__agy-native/health').then(r => r.json()).catch(() => undefined)
    await waitFor(health)
    if (enabled) await waitFor(() => child.exitCode === 0)
    else await new Promise(r => setTimeout(r, 400))
    assert.equal(fs.readFileSync(profile, 'utf8'), text)
    assert.equal(fs.existsSync(path.join(data, 'backups')), false)
    child.kill()
  }
})
