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
    options: { port, upstream: 'http://127.0.0.1:9', backupProfiles: true }, env, home, loginShell: '/bin/zsh', platform: 'darwin',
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
  assert.match(next.optionsKey, /^[0-9a-f]{64}$/)
  assert.notEqual(next.optionsKey, first.optionsKey)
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
  assert.match(startedBy.calls[0].args.at(-1), /daemon\.mjs$/)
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

// Instrument only the isolated home's files. Fail on reads as well as writes,
// including cleanup checks on profiles where the plugin never added anything.
test('manual mode leaves every profile and app setting alone, including when the row goes off', async t => {
  const home = tempDir('agy-native-manual-')
  const state = path.join(home, 'state.json')
  const data = path.join(home, 'data')
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data }
  const port = await freePort()
  const file = path.join(home, '.zshrc')
  const original = '# >>> magpie agy-native >>>\nold entry\n# <<< magpie agy-native <<<\n'
  fs.writeFileSync(file, original)
  fs.writeFileSync(state, JSON.stringify({ enabled: true, gatewayUrl: 'http://127.0.0.1:9', models: [] }))
  const ops = []
  const restore = []
  for (const key of ['readFileSync', 'writeFileSync', 'statSync', 'accessSync', 'realpathSync']) {
    const fn = fs[key]
    fs[key] = function (name, ...args) {
      const rel = typeof name === 'string' ? path.relative(home, name) : ''
      if (/^\.(zsh|profile|bash|gemini|antigravity|config)/.test(rel)) ops.push([key, rel])
      return fn.call(this, name, ...args)
    }
    restore.push(() => { fs[key] = fn })
  }
  let supervisor
  try {
    supervisor = startSupervisor({ options: { port, shell: 'off' }, env, home, platform: 'darwin', checkEvery: 100 })
    await waitFor(() => health(port))
    fs.writeFileSync(state, '{}')
    await supervisor.ensure()
    await waitFor(async () => (await health(port))?.connected === false)
  } finally {
    supervisor?.stop()
    stopDaemon(data)
    for (const reset of restore) reset()
  }
  assert.deepEqual(ops, [])
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.ok(!fs.existsSync(path.join(data, 'backups')))
  assert.ok(!fs.existsSync(path.join(data, 'profiles.json')))
})

test('automatic mode manages only its own profiles, copies no contents and notices edits', async t => {
  const home = tempDir('agy-native-auto-')
  const state = path.join(home, 'state.json')
  const data = path.join(home, 'data')
  const port = await freePort()
  const file = path.join(home, '.zshrc')
  const keep = path.join(home, '.profile')
  const original = '# MY-PRIVATE-PROFILE\n'
  const unrelated = '# >>> magpie agy-native >>>\nunrelated\n# <<< magpie agy-native <<<\n'
  fs.writeFileSync(file, original)
  fs.writeFileSync(keep, unrelated)
  fs.writeFileSync(state, '{}')
  const supervisor = startSupervisor({
    options: { port }, env: { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data },
    home, loginShell: '/bin/zsh', platform: 'darwin', checkEvery: 100,
  })
  t.after(() => { supervisor.stop(); stopDaemon(data) })
  assert.equal(fs.readFileSync(keep, 'utf8'), unrelated)
  assert.ok(!fs.existsSync(path.join(data, 'profiles.json')), 'no profiles to track on a fresh installation')
  fs.writeFileSync(state, JSON.stringify({ gatewayUrl: 'http://127.0.0.1:9' }))
  await waitFor(() => health(port))
  const block = () => fs.readFileSync(file, 'utf8').includes('export CLOUD_CODE_URL=')
  await waitFor(block)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'profiles.json'), 'utf8')), ['.zshrc'])
  fs.writeFileSync(file, original + '# edited\n')
  await waitFor(block)
  fs.writeFileSync(state, '{}')
  await waitFor(() => !block())
  assert.equal(fs.readFileSync(file, 'utf8'), original + '# edited\n')
  assert.equal(fs.readFileSync(keep, 'utf8'), unrelated)
  assert.ok(!fs.existsSync(path.join(data, 'backups')))
})

test('a proxy-only change triggers a handover without publishing or saving its credentials', async t => {
  const home = tempDir('agy-native-proxy-options-')
  const state = path.join(home, 'state.json')
  const data = path.join(home, 'data')
  const port = await freePort()
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ proxy: 'http://legacy:OLD-TEST@localhost:3128' }))
  fs.writeFileSync(path.join(data, '.env'), 'AGY_NATIVE_PORT=1\n')
  fs.writeFileSync(state, JSON.stringify({ gatewayUrl: 'http://127.0.0.1:9' }))
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: state, AGY_NATIVE_DATA: data }
  const logs = []
  const start = pass => startSupervisor({
    options: { shell: 'off', port, proxy: 'http://synthetic:' + pass + '@proxy.invalid:1234' },
    env, home, platform: 'darwin', checkEvery: 200, log: (_, msg) => logs.push(msg),
  })
  let supervisor = start('FIRST-TEST')
  t.after(() => { supervisor.stop(); stopDaemon(data) })
  const first = await waitFor(() => health(port))
  supervisor.stop()
  supervisor = start('SECOND-TEST')
  const next = await waitFor(async () => {
    const now = await health(port)
    return now && now.pid !== first.pid && now
  }, 15000)
  assert.notEqual(first.optionsKey, next.optionsKey)
  await waitFor(async () => (await health(port))?.lastSupervisor > next.lastSupervisor)
  assert.equal((await health(port)).leaving, false, 'the new proxy settings agree')
  for (const value of [JSON.stringify([first, next, logs]), fs.readFileSync(path.join(data, 'options.json'), 'utf8'),
    fs.readFileSync(path.join(data, 'daemon.log'), 'utf8')]) {
    assert.doesNotMatch(value, /FIRST-TEST|SECOND-TEST|OLD-TEST|synthetic|proxy\.invalid/)
  }
})

test('an old automatic installation checks for leftover blocks once, even if the row is off', async () => {
  const home = tempDir('agy-native-upgrade-')
  const data = path.join(home, 'data')
  const file = path.join(home, '.bashrc')
  const port = await freePort()
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, 'options.json'), JSON.stringify({ port, shell: 'all' }))
  const block = '# user\n\n# >>> magpie agy-native >>>\nold entry\n# <<< magpie agy-native <<<\n'
  fs.writeFileSync(file, block)
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: path.join(home, 'state.json'), AGY_NATIVE_DATA: data }
  const start = () => startSupervisor({ options: { port }, env, home, platform: 'darwin' })
  let supervisor = start()
  try {
    await supervisor.ensure()
    assert.equal(fs.readFileSync(file, 'utf8'), '# user\n')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'profiles.json'), 'utf8')), [])
    supervisor.stop()
    fs.writeFileSync(file, block)
    supervisor = start()
    await supervisor.ensure()
    assert.equal(fs.readFileSync(file, 'utf8'), block, 'do not repeat a full profile check')
  } finally { supervisor.stop() }
})

test('manual mode leaves the Windows variable untouched even on a disabled row', async () => {
  const home = tempDir('agy-native-manual-windows-')
  const port = await freePort()
  const env = { ...homeEnv(home), AGY_NATIVE_STATE: path.join(home, 'state.json'), AGY_NATIVE_DATA: path.join(home, 'data') }
  const calls = []
  const winenv = { read: async () => calls.push('read'), write: async () => calls.push('write') }
  const supervisor = startSupervisor({ options: { port, shell: 'off' }, env, home, platform: 'win32', winenv })
  try {
    await supervisor.ensure()
    assert.deepEqual(calls, [])
  } finally { supervisor.stop() }
})
