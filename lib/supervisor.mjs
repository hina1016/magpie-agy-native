// Runs in magpie's plugin host: keeps the endpoint daemon running and Antigravity
// pointed at it while the agent row is switched on (the shell profile block on macOS
// and Linux, the user's environment on Windows), and takes that out when it is
// switched off. The daemon is a process of its own, so a plugin host that
// restarts (a plugin installed, updated or switched) never takes it down (on Windows
// it is started out of magpie's job for that, winstart.mjs); it winds itself down once
// the row is off, or magpie has gone, and nothing has used it for a while. A daemon of
// another version, or with other options, hands over to a new one without cutting a
// request (handover.mjs).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NAME, VERSION, HEALTH_PATH, EXIT_PATH, HANDOVER_PATH, SUPERVISOR_HEADER, stateFile, dataDir, readJSON, writeJSON, optionsOf, connected } from './paths.mjs'
import { waitingSuccessor } from './handover.mjs'
import { blockFor, profilesFor, allProfiles, applyBlock, loginShellOf } from './shell.mjs'
import { volatileEnv, KEY as VOLATILE_KEY } from './winenv.mjs'
import { startOutsideJob } from './winstart.mjs'
import { askLocal } from './local.mjs'

const CHECK_EVERY = 30 * 1000
const SPAWN_GAP = 10 * 1000

async function health(port) {
  const reply = await askLocal(port, HEALTH_PATH, { headers: { [SUPERVISOR_HEADER]: '1' } })
  if (!reply) return undefined
  if (reply.status < 200 || reply.status > 299) return { other: true }
  return reply.json?.name === NAME ? reply.json : { other: true }
}

// -1, 0 or 1 as version a is older than, the same as or newer than b.
export function compareVersions(a, b) {
  const parts = v => String(v).split(/[.-]/).map(n => (Number.isFinite(Number(n)) ? Number(n) : 0))
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1
  }
  return 0
}

function gatewayModeFiles(home) {
  return [path.join(home, '.gemini', 'config', 'config.json'), path.join(home, '.antigravity', 'settings.json')]
}

export function startSupervisor({
  options: rawOptions = {},
  log = () => {},
  env = process.env,
  home = os.homedir(),
  execPath = process.execPath,
  daemonPath = fileURLToPath(new URL('../daemon.mjs', import.meta.url)),
  platform = process.platform,
  loginShell = loginShellOf(env, { platform }),
  checkEvery = CHECK_EVERY,
  winenv = volatileEnv,
  startOutside = startOutsideJob,
} = {}) {
  if (globalThis.__agyNativeSupervisor) return globalThis.__agyNativeSupervisor
  const options = optionsOf(rawOptions)
  const file = stateFile(env, home)
  const dir = dataDir(env, home)
  const optionsFile = path.join(dir, 'options.json')
  let lastSpawn = 0
  let starting = false
  let running = false
  let again = false
  let warned = ''
  let stopped = false
  let handingOver = ''
  // Windows: CLOUD_CODE_URL in the user's environment as last read or written, and how
  // many checks in a row found no endpoint of ours on the port.
  let volatile
  let missed = 0

  function writeOptions() {
    if (JSON.stringify(readJSON(optionsFile, null)) !== JSON.stringify(options)) writeJSON(optionsFile, options)
  }

  function spawnDaemon(what, childEnv) {
    const child = spawn(execPath, [daemonPath], { detached: true, stdio: 'ignore', windowsHide: true, env: childEnv })
    // A runtime that can't be started (gone with an update of magpie's Bun, or held
    // back by an antivirus) must not take the plugin host down with it.
    child.on('error', error => log('error', `could not start ${what}: ${error.message}`))
    child.unref()
    if (child.pid) log('info', `started ${what} (pid ${child.pid}) on 127.0.0.1:${options.port}`)
  }

  // On Windows by WMI, out of magpie's job (winstart.mjs), or else as before, in it.
  function startDaemon(what = `the ${NAME} endpoint`) {
    if (starting || Date.now() - lastSpawn < SPAWN_GAP) return
    lastSpawn = Date.now()
    const childEnv = { ...env, AGY_NATIVE_STATE: file, AGY_NATIVE_DATA: dir }
    const started = platform !== 'win32'
      ? Promise.resolve(spawnDaemon(what, childEnv))
      : startOutside(execPath, [daemonPath], { env: childEnv, cwd: dir }).then(
        pid => log('info', `started ${what} (pid ${pid}) on 127.0.0.1:${options.port}, outside magpie's job`),
        error => {
          log('warn', `could not start ${what} outside magpie's job (${error.message}): started in it, so it stops whenever magpie or its plugin host does`)
          spawnDaemon(what, childEnv)
        })
    starting = true
    // Look again once it is up, rather than at the next check: on Windows the
    // variable is set only once the endpoint answers.
    started.finally(() => {
      starting = false
      setTimeout(ensure, 2000).unref?.()
    })
  }

  function control(route) {
    let token = ''
    try {
      token = fs.readFileSync(path.join(dir, 'control.token'), 'utf8').trim()
    } catch {}
    return askLocal(options.port, route, { method: 'POST', headers: { 'x-agy-native-token': token, 'content-length': '0' } })
  }

  async function ensureDaemon() {
    const now = await health(options.port)
    if (now?.other) {
      log('error', `port ${options.port} is used by another program; set "port" in the plugin's options`)
      return
    }
    if (now && now.version === VERSION && now.optionsKey === JSON.stringify(options)) {
      // The new endpoint hands over only once the old one's requests finish.
      if (now.googleTransport !== 'go-crashed' || now.inFlight > 0) return
      log('warn', 'the Go forwarder stopped; restarting the endpoint to recover new requests')
    }
    // A newer endpoint is left alone: an older plugin host, still running until magpie
    // starts it again, must not take it back down.
    if (now && compareVersions(now.version, VERSION) > 0) return
    if (now?.handover) {
      // An older version, or options changed: it goes once the new endpoint waits for
      // the port and no request is in flight, so nothing it is serving is cut.
      if (!now.leaving) await control(HANDOVER_PATH)
      const change = now.version === VERSION ? `${VERSION}, options changed` : `${now.version} → ${VERSION}`
      if (handingOver !== change) {
        handingOver = change
        log('info', `updating the endpoint (${change}): the new one takes over once no request is in flight`)
      }
      if (!waitingSuccessor(dir)) startDaemon('the new endpoint')
      return
    }
    if (now) {
      // Before 0.1.8 an endpoint knew only how to stop at once.
      await control(EXIT_PATH)
      for (let i = 0; i < 20 && (await health(options.port)); i++) await new Promise(r => setTimeout(r, 150))
      log('info', `restarting the endpoint (was ${now.version}, now ${VERSION})`)
      lastSpawn = 0
    }
    startDaemon()
  }

  function applyShell(on) {
    const scope = on ? options.shell : 'off'
    const backups = path.join(dir, 'backups')
    const wanted = scope === 'off' ? [] : profilesFor(home, loginShell, env, { platform, scope })
    const keep = new Set(wanted.map(p => p.file))
    for (const p of wanted) {
      try {
        if (applyBlock(p.file, blockFor(p.kind, options.port, scope), backups)) log('info', `CLOUD_CODE_URL block written to ${p.file}`)
      } catch (error) {
        log('error', `could not write ${p.file}: ${error.message}`)
      }
    }
    for (const p of allProfiles(home, env)) {
      if (keep.has(p.file)) continue
      try {
        if (applyBlock(p.file, undefined, backups)) log('info', `CLOUD_CODE_URL block taken out of ${p.file}`)
      } catch (error) {
        log('error', `could not update ${p.file}: ${error.message}`)
      }
    }
  }

  // Windows: CLOUD_CODE_URL goes into HKCU\Volatile Environment while the row is on
  // and the plugin's endpoint answers on the port (winenv.mjs). A port left free for a
  // moment, as an endpoint hands over to its successor, keeps it for one more check;
  // another program on the port, not even that.
  async function applyVolatile(on) {
    const url = `http://127.0.0.1:${options.port}`
    const wanted = on && options.shell !== 'off'
    let up = false
    let other = false
    if (wanted) {
      const now = await health(options.port)
      up = Boolean(now && !now.other)
      other = Boolean(now?.other)
      missed = up ? 0 : missed + 1
    }
    // Read again at every check while it is wanted (reg.exe, a few milliseconds): an
    // endpoint that stops takes the value out itself (daemon.mjs), and one that goes
    // just as its successor starts would otherwise leave the successor without it.
    if (volatile === undefined || wanted) volatile = await winenv.read()
    const want = wanted && (up || (!other && missed < 2 && volatile === url)) ? url : ''
    // Only the plugin's own value is taken out.
    if (volatile === want || (!want && volatile !== url)) return
    try {
      await winenv.write(want)
      volatile = want
      log('info', want
        ? `CLOUD_CODE_URL=${url} set in ${VOLATILE_KEY}, for programs started from now on`
        : `CLOUD_CODE_URL taken out of ${VOLATILE_KEY}`)
    } catch (error) {
      volatile = undefined
      log('error', `could not update CLOUD_CODE_URL in ${VOLATILE_KEY}: ${error.message}`)
    }
  }

  function checkGatewayMode() {
    const on = gatewayModeFiles(home).filter(f => readJSON(f, {})?.gateway?.enabled === true)
    const key = on.join(',')
    if (key && key !== warned) {
      log('warn', `Antigravity is on a gateway (gateway.enabled in ${key}): it then asks Google for nothing, so its own models and ${NAME}'s are not listed. Switch the Antigravity row off on magpie's Agents page.`)
    }
    warned = key
  }

  async function ensure() {
    if (stopped) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeOptions()
      const on = connected(readJSON(file, {}))
      if (on) {
        await ensureDaemon()
        checkGatewayMode()
      }
      if (platform === 'win32') await applyVolatile(on)
      else applyShell(on)
    } catch (error) {
      log('error', `supervisor: ${error.message}`)
    } finally {
      running = false
      if (again) {
        again = false
        ensure()
      }
    }
  }

  let debounce
  const schedule = () => {
    clearTimeout(debounce)
    debounce = setTimeout(ensure, 300)
  }
  let watcher
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    watcher = fs.watch(path.dirname(file), (event, name) => {
      if (!name || String(name) === path.basename(file)) schedule()
    })
    watcher.unref?.()
  } catch {}
  const timer = setInterval(ensure, checkEvery)
  timer.unref?.()
  const supervisor = {
    ensure,
    stop() {
      stopped = true
      clearInterval(timer)
      clearTimeout(debounce)
      watcher?.close()
      delete globalThis.__agyNativeSupervisor
    },
  }
  globalThis.__agyNativeSupervisor = supervisor
  ensure()
  return supervisor
}
