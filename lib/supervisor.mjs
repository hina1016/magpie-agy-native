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
import { NAME, VERSION, HEALTH_PATH, EXIT_PATH, HANDOVER_PATH, SUPERVISOR_HEADER, stateFile, dataDir, readJSON, writeJSON, optionsOf, optionsKey, connected } from './paths.mjs'
import { waitingSuccessor } from './handover.mjs'
import { blockFor, profilesFor, managedProfiles, needsProfileMigration, PROFILE_LIST, applyBlock, loginShellOf } from './shell.mjs'
import { volatileEnv, KEY as VOLATILE_KEY } from './winenv.mjs'
import { startOutsideJob } from './winstart.mjs'
import { askLocal } from './local.mjs'
import { daemonEnv } from './child-env.mjs'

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

export function startSupervisor({
  options: rawOptions = {},
  log = () => {},
  env = process.env,
  home = os.homedir(),
  execPath = process.execPath,
  daemonPath = fileURLToPath(new URL('../daemon.mjs', import.meta.url)),
  platform = process.platform,
  loginShell,
  checkEvery = CHECK_EVERY,
  winenv = volatileEnv,
  startOutside = startOutsideJob,
} = {}) {
  if (globalThis.__agyNativeSupervisor) return globalThis.__agyNativeSupervisor
  const options = optionsOf(rawOptions)
  const file = stateFile(env, home)
  const dir = dataDir(env, home)
  const optionsFile = path.join(dir, 'options.json')
  const legacy = needsProfileMigration(readJSON(optionsFile, {}))
  let lastSpawn = 0
  let starting = false
  let running = false
  let again = false
  // Running from the plugin's data folder with env loading disabled keeps
  // Bun from picking up unrelated variables in a working directory's .env.
  const daemonArgs = typeof Bun === 'undefined' ? [daemonPath] : ['--no-env-file', daemonPath]
  let stopped = false
  let handingOver = ''
  // Windows: CLOUD_CODE_URL in the user's environment as last read or written, and how
  // many checks in a row found no endpoint of ours on the port.
  let volatile
  let missed = 0

  function writeOptions() {
    // An authenticated proxy belongs to the launch environment only.
    const { proxy, ...saved } = options
    if (JSON.stringify(readJSON(optionsFile, null)) !== JSON.stringify(saved)) writeJSON(optionsFile, saved)
  }

  function spawnDaemon(what, childEnv) {
    // A runtime that can't be started (gone with an update of magpie's Bun, or held
    // back by an antivirus) must not take the plugin host down with it. A spawn
    // error may quote a rejected environment value, so report only its code.
    const failed = error => log('error', `could not start ${what}: ${error.code || 'spawn failed'}`)
    try {
      const child = spawn(execPath, daemonArgs, { detached: true, cwd: dir, stdio: 'ignore', windowsHide: true, env: childEnv })
      child.on('error', failed)
      child.unref()
      if (child.pid) log('info', `started ${what} (pid ${child.pid}) on 127.0.0.1:${options.port}`)
    } catch (error) {
      failed(error)
    }
  }

  // On Windows by WMI, out of magpie's job (winstart.mjs), or else as before, in it.
  function startDaemon(what = `the ${NAME} endpoint`) {
    if (starting || Date.now() - lastSpawn < SPAWN_GAP) return
    lastSpawn = Date.now()
    const childEnv = daemonEnv(env, platform)
    childEnv.AGY_NATIVE_STATE = file
    childEnv.AGY_NATIVE_DATA = dir
    if (options.proxy) childEnv.AGY_NATIVE_GOOGLE_PROXY = options.proxy
    const started = platform !== 'win32'
      ? Promise.resolve(spawnDaemon(what, childEnv))
      : startOutside(execPath, daemonArgs, { env: childEnv, cwd: dir }).then(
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

  function controlToken() {
    try {
      return fs.readFileSync(path.join(dir, 'control.token'), 'utf8').trim()
    } catch { return '' }
  }

  function control(route) {
    return askLocal(options.port, route, { method: 'POST', headers: { 'x-agy-native-token': controlToken(), 'content-length': '0' } })
  }

  async function ensureDaemon() {
    const now = await health(options.port)
    if (now?.other) {
      log('error', `port ${options.port} is used by another program; set "port" in the plugin's options`)
      return
    }
    if (now && now.version === VERSION && now.optionsKey === optionsKey(options, controlToken(), env)) {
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

  // Only open a profile when it or the desired block changes. Check for
  // previous versions' blocks once on startup, including after an upgrade.
  const checked = new Map()
  let managed
  function syncProfile(file, block, backups) {
    const stamp = () => {
      const s = fs.statSync(file, { throwIfNoEntry: false })
      return s ? [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/') : ''
    }
    const previous = checked.get(file)
    const before = stamp()
    if (previous && previous.stamp === before && previous.block === block) return false
    const changed = Boolean(before || block) && applyBlock(file, block, backups, { backup: options.backupProfiles })
    checked.set(file, { block, stamp: changed ? stamp() : before })
    return changed
  }

  function applyShell(on) {
    const scope = on ? options.shell : 'off'
    const backups = path.join(dir, 'backups')
    if (on) loginShell ??= loginShellOf(env, { platform })
    const wanted = scope === 'off' ? [] : profilesFor(home, loginShell, env, { platform, scope })
    const keep = new Set(wanted.map(p => p.file))
    managed ??= new Set(managedProfiles(home, env, dir, legacy).map(p => p.file))
    // Magpie runs the entry on installation, before the user chooses a mode.
    if (!on && !managed.size) return
    const previous = [...managed]
    const remember = files => writeJSON(path.join(dir, PROFILE_LIST), files.map(file => path.basename(file)))
    for (const file of keep) managed.add(file)
    // Record intent before touching a profile, even if interrupted mid-write.
    if (managed.size !== previous.length || !fs.existsSync(path.join(dir, PROFILE_LIST))) remember([...managed])
    for (const p of wanted) {
      try {
        if (syncProfile(p.file, blockFor(p.kind, options.port, scope), backups)) log('info', `CLOUD_CODE_URL block written to ${p.file}`)
      } catch (error) {
        log('error', `could not write ${p.file}: ${error.message}`)
      }
    }
    for (const file of previous) {
      if (keep.has(file)) continue
      try {
        if (syncProfile(file, undefined, backups)) log('info', `CLOUD_CODE_URL block taken out of ${file}`)
        managed.delete(file)
      } catch (error) {
        log('error', `could not update ${file}: ${error.message}`)
      }
    }
    if (previous.some(file => !managed.has(file))) remember([...managed])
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
      if (on) await ensureDaemon()
      if (options.shell === 'off') return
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
