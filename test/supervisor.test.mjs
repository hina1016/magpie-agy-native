// The supervisor in a home of its own: it starts the real daemon and points
// Antigravity at it while the row is on (the shell block, or on Windows the user's
// environment), and takes that out when the row goes off.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { startSupervisor, compareVersions } from '../lib/supervisor.mjs'
import { request } from './request.mjs'
import { tempDir } from './tempdir.mjs'

test('compareVersions orders plugin versions', () => {
  assert.equal(compareVersions('0.1.1', '0.1.0'), 1)
  assert.equal(compareVersions('0.1.0', '0.1.10'), -1)
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0)
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1)
})

const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

async function waitFor(check, ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 100))
  }
}

const health = port => request(`http://127.0.0.1:${port}/__agy-native/health`).then(r => r.json()).catch(() => undefined)

// The environment of a home of its own: os.homedir() reads USERPROFILE on Windows.
const homeEnv = home => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot })

function stopDaemon(data) {
  try {
    process.kill(Number(fs.readFileSync(path.join(data, 'daemon.pid'), 'utf8')))
  } catch {}
}

// winstart.mjs's start through WMI, as a plain detached spawn that records the call.
function outsideJob() {
  const calls = []
  return {
    calls,
    start: async (file, args, options) => {
      calls.push({ file, args, ...options })
      const child = spawn(file, args, { detached: true, stdio: 'ignore', env: options.env, cwd: options.cwd })
      child.unref()
      return child.pid
    },
  }
}

// HKCU\\Volatile Environment as a value in memory.
function fakeVolatile(value = '') {
  const writes = []
  return { writes, get value() { return value }, set value(v) { value = v }, read: async () => value, write: async url => { writes.push(url); value = url } }
}

test('the row switched on starts the endpoint and the block; switched off takes the block out', async t => {
  const home = tempDir('agy-native-home-')
  const zshrc = path.join(home, '.zshrc')
  fs.writeFileSync(zshrc, '# mine\n')
  const state = path.join(home, '.config', 'magpie', 'agy-native.json')
  const data = path.join(home, '.config', 'magpie', 'agy-native')
  fs.mkdirSync(path.dirname(state), { recursive: true })
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [{ id: 'a/b', name: 'B' }] }))
  const port = await freePort()
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data }
  const logs = []
  const supervisor = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env, home, loginShell: '/bin/zsh', platform: 'darwin',
    execPath: process.execPath, checkEvery: 200, log: (level, message) => logs.push(`${level} ${message}`),
  })
  t.after(() => {
    supervisor.stop()
    stopDaemon(data)
  })

  const up = await waitFor(() => health(port))
  assert.equal(up.connected, true)
  assert.equal(up.models, 1)
  // its checks tell the endpoint magpie is there (the test's own don't)
  await waitFor(async () => (await health(port)).lastSupervisor > up.lastSupervisor)
  await waitFor(() => fs.readFileSync(zshrc, 'utf8').includes(`export CLOUD_CODE_URL=http://127.0.0.1:${port}`))
  assert.ok(fs.existsSync(path.join(data, 'backups', 'zshrc.' + path.basename(home) + '.before-agy-native')))

  fs.writeFileSync(state, '{}')
  await supervisor.ensure()
  await waitFor(() => fs.readFileSync(zshrc, 'utf8') === '# mine\n')
  assert.equal((await health(port)).connected, false, 'the endpoint stays up for language servers started before')

  // a second supervisor (another plugin host) finds the endpoint there and starts no other
  const token = fs.readFileSync(path.join(data, 'control.token'), 'utf8').trim()
  const bye = await request(`http://127.0.0.1:${port}/__agy-native/exit`, { method: 'POST', headers: { 'x-agy-native-token': token } })
  assert.equal(bye.status, 204)
  await waitFor(async () => !(await health(port)))
  assert.ok(logs.some(line => line.includes('started the magpie-agy-native endpoint')), logs.join('\n'))
})

test('options changed: the endpoint hands over to a new one instead of being stopped', async t => {
  const home = tempDir('agy-native-home-')
  const state = path.join(home, '.config', 'magpie', 'agy-native.json')
  const data = path.join(home, '.config', 'magpie', 'agy-native')
  fs.mkdirSync(path.dirname(state), { recursive: true })
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const port = await freePort()
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data }
  const logs = []
  const start = options => startSupervisor({
    options, env, home, loginShell: '/bin/zsh', platform: 'darwin', execPath: process.execPath, checkEvery: 200,
    log: (level, message) => logs.push(`${level} ${message}`),
  })
  let supervisor = start({ port, upstream: 'http://127.0.0.1:9', shell: 'off' })
  t.after(() => {
    supervisor.stop()
    stopDaemon(data)
  })
  const first = await waitFor(() => health(port))
  supervisor.stop()

  // the plugin host comes back with other options
  supervisor = start({ port, upstream: 'http://127.0.0.1:9', shell: 'off', maxEntries: 50 })
  const next = await waitFor(async () => {
    const now = await health(port)
    return now && now.pid !== first.pid && now
  }, 15000)
  assert.match(next.optionsKey, /"maxEntries":50/)
  assert.ok(logs.some(line => line.includes('updating the endpoint') && line.includes('options changed')), logs.join('\n'))
  assert.ok(!logs.some(line => line.includes('restarting the endpoint')), logs.join('\n'))
})

test('on Windows the row switched on sets CLOUD_CODE_URL in the user’s environment once the endpoint answers, and switched off takes it out', async t => {
  const home = tempDir('agy-native-home-')
  const zshrc = path.join(home, '.zshrc')
  fs.writeFileSync(zshrc, '# mine\n')
  const state = path.join(home, '.config', 'magpie', 'agy-native.json')
  const data = path.join(home, '.config', 'magpie', 'agy-native')
  fs.mkdirSync(path.dirname(state), { recursive: true })
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const startedBy = outsideJob()
  const volatile = fakeVolatile()
  const logs = []
  const supervisor = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, loginShell: '/bin/zsh', platform: 'win32', winenv: volatile, startOutside: startedBy.start,
    execPath: process.execPath, checkEvery: 200, log: (level, message) => logs.push(`${level} ${message}`),
  })
  t.after(() => {
    supervisor.stop()
    stopDaemon(data)
  })

  await waitFor(() => volatile.value === url)
  assert.ok(await health(port), 'set once the endpoint answers')
  assert.equal(startedBy.calls.length, 1, 'started outside magpie’s job')
  assert.equal(startedBy.calls[0].file, process.execPath)
  assert.match(startedBy.calls[0].args[0], /daemon\.mjs$/)
  assert.equal(startedBy.calls[0].env.AGY_NATIVE_STATE, state)
  assert.equal(startedBy.calls[0].cwd, data)
  assert.ok(logs.some(line => line.includes("outside magpie's job")), logs.join('\n'))
  assert.equal(fs.readFileSync(zshrc, 'utf8'), '# mine\n', 'no shell profile is written')
  await new Promise(r => setTimeout(r, 600))
  assert.deepEqual(volatile.writes, [url], 'written once, not at every check')

  // taken out by something else while the endpoint answers (an endpoint that went just
  // as its successor started): written back at the next check
  volatile.value = ''
  await waitFor(() => volatile.value === url)
  assert.deepEqual(volatile.writes, [url, url])

  fs.writeFileSync(state, '{}')
  await supervisor.ensure()
  assert.equal(volatile.value, '')
  assert.deepEqual(volatile.writes, [url, url, ''])
  assert.ok(logs.some(line => line.includes('taken out of HKCU\\Volatile Environment')), logs.join('\n'))

  // a value that isn't the plugin's is left alone
  volatile.value = 'http://127.0.0.1:1'
  supervisor.stop()
  const again = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, platform: 'win32', winenv: volatile, execPath: process.execPath, checkEvery: 200,
  })
  t.after(() => again.stop())
  await again.ensure()
  assert.equal(volatile.value, 'http://127.0.0.1:1')
})

test('on Windows another program on the port gets no CLOUD_CODE_URL, and a port free for one check keeps it', async t => {
  const home = tempDir('agy-native-home-')
  const state = path.join(home, 'agy-native.json')
  const data = path.join(home, 'data')
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const other = http.createServer((req, res) => res.end('{"name":"something-else"}'))
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve))
  t.after(() => other.close())
  const { port } = other.address()
  // the plugin's value, left from before: taken out at the first check
  const volatile = fakeVolatile(`http://127.0.0.1:${port}`)
  const logs = []
  const supervisor = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, platform: 'win32', winenv: volatile, execPath: process.execPath, checkEvery: 60000,
    log: (level, message) => logs.push(`${level} ${message}`),
  })
  t.after(() => supervisor.stop())
  await waitFor(() => logs.some(line => line.includes('is used by another program')))
  await waitFor(() => volatile.value === '')
  await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(volatile.writes, [''], 'not set again')

  // the plugin's value, and the port free for a moment (an endpoint handing over): kept
  // for one check, taken out at the second
  await new Promise(resolve => other.close(resolve))
  volatile.value = `http://127.0.0.1:${port}`
  volatile.writes.length = 0
  supervisor.stop()
  const quiet = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, platform: 'win32', winenv: volatile, execPath: '/nonexistent/runtime', checkEvery: 60000,
    startOutside: async () => { throw new Error('not here') },
  })
  t.after(() => quiet.stop())
  // its first check runs as it starts
  await new Promise(r => setTimeout(r, 300))
  assert.equal(volatile.value, `http://127.0.0.1:${port}`, 'kept at the first check')
  quiet.ensure()
  await waitFor(() => volatile.value === '')
  assert.deepEqual(volatile.writes, [''], 'taken out at the second')
})

test('on Windows, an endpoint WMI can’t start is started in magpie’s job as before, with a warning', async t => {
  const home = tempDir('agy-native-home-')
  const state = path.join(home, 'agy-native.json')
  const data = path.join(home, 'data')
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', gatewayKey: 'k', models: [] }))
  const port = await freePort()
  const volatile = fakeVolatile()
  const logs = []
  const supervisor = startSupervisor({
    options: { port, upstream: 'http://127.0.0.1:9' }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, platform: 'win32', winenv: volatile, execPath: process.execPath, checkEvery: 200,
    startOutside: async () => { throw new Error('Win32_Process.Create returned 2') },
    log: (level, message) => logs.push(`${level} ${message}`),
  })
  t.after(() => {
    supervisor.stop()
    stopDaemon(data)
  })
  await waitFor(() => volatile.value === `http://127.0.0.1:${port}`)
  assert.ok(await health(port))
  assert.ok(logs.some(line => line.startsWith('warn ') && line.includes('Win32_Process.Create returned 2')), logs.join('\n'))
  assert.ok(logs.some(line => line.startsWith('info started the magpie-agy-native endpoint (pid ')), logs.join('\n'))
})
