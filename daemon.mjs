// The plugin's local Cloud Code endpoint, run as a process of its own (by magpie's
// Bun, started from index.mjs). `node daemon.mjs` runs it by hand; AGY_NATIVE_STATE
// and AGY_NATIVE_DATA move its files, AGY_NATIVE_PORT its port, AGY_NATIVE_ECHO=1
// copies its log to stderr, and AGY_NATIVE_CHECK_MS shortens its minute between
// checks of the row (for tests). AGY_NATIVE_GONE_MS and AGY_NATIVE_RETIRE_MS change how
// long it waits before it goes once magpie has gone, and AGY_NATIVE_SLEEP_MS how late
// a check has to come to mean the computer slept (below).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { createProxy } from './lib/proxy.mjs'
import { claimSuccession, waitingSuccessor, DRAIN_MS } from './lib/handover.mjs'
import { managedProfiles, needsProfileMigration, applyBlock } from './lib/shell.mjs'
import { forgetVolatile, KEY as VOLATILE_KEY } from './lib/winenv.mjs'
import { askLocal } from './lib/local.mjs'
import { NAME, VERSION, HEALTH_PATH, stateFile, dataDir, readJSON, makeLogger, connected, optionsOf } from './lib/paths.mjs'

const ms = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback)
const IDLE_MS = 10 * 60 * 1000
const CHECK_MS = ms('AGY_NATIVE_CHECK_MS', 60 * 1000)
// magpie checks on the endpoint every 30 seconds while the row is on; none for this
// long, and magpie is gone (quit, or its plugin host stopped).
const GONE_MS = ms('AGY_NATIVE_GONE_MS', 2 * 60 * 1000)
// With magpie gone, the endpoint goes once nothing has used it for this long.
const RETIRE_MS = ms('AGY_NATIVE_RETIRE_MS', 30 * 60 * 1000)
// A check this much later than due: the computer slept (see the checks below).
const SLEEP_MS = ms('AGY_NATIVE_SLEEP_MS', 30 * 1000)
// How often a successor tries the port while the endpoint in place finishes.
const RETRY_MS = 50
const dir = dataDir()
const file = stateFile()
fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
const log = makeLogger(dir, { echo: process.env.AGY_NATIVE_ECHO === '1' })
const optionsFile = path.join(dir, 'options.json')
const savedOptions = readJSON(optionsFile, {})
const options = optionsOf(savedOptions)
if (process.env.AGY_NATIVE_PORT) options.port = Number(process.env.AGY_NATIVE_PORT)

const tokenFile = path.join(dir, 'control.token')
let token = ''
try {
  token = fs.readFileSync(tokenFile, 'utf8').trim()
} catch {}
if (!token) {
  token = randomBytes(24).toString('hex')
  fs.writeFileSync(tokenFile, token, { mode: 0o600 })
}

let stopping = false
let handingOver = 0
const proxy = createProxy({
  stateFile: file, dataDir: dir, options, log, token,
  onExit: () => stop('asked to make way'),
  onHandover: startHandover,
  onIdle: () => handOver(),
})

function stop(why, { handover = false } = {}) {
  if (stopping) return
  stopping = true
  log('info', `stopping: ${why}`)
  // On Windows CLOUD_CODE_URL goes with the endpoint, unless a successor takes the port.
  const forget = handover ? undefined : forgetVariable()
  setTimeout(() => process.exit(0), process.platform === 'win32' ? 15000 : 3000).unref()
  Promise.allSettled([proxy.close(), forget]).finally(() => process.exit(0))
}

// Asked to hand over (handover.mjs): go once the successor waits and no request is
// in flight. Until then, every request is served as before.
function startHandover() {
  if (handingOver || stopping) return
  handingOver = Date.now()
  log('info', `asked to hand over: going once the new endpoint is waiting and no request is in flight (${proxy.inFlight} now)`)
  setInterval(handOver, 250)
  handOver()
}

function handOver() {
  if (!handingOver || stopping) return
  const next = waitingSuccessor(dir)
  if (!next) return
  if (proxy.inFlight === 0) {
    stop(`handing over to ${next.version} (pid ${next.pid})`, { handover: true })
  } else if (Date.now() - handingOver > DRAIN_MS) {
    stop(`handing over to ${next.version} (pid ${next.pid}) after ${DRAIN_MS / 60000} minutes, with ${proxy.inFlight} requests still in flight`, { handover: true })
  }
}

function holderOf(port) {
  return askLocal(port, HEALTH_PATH).then(reply => reply?.json)
}

// The endpoint on the port is handing over: wait for the port as its successor.
async function takeOver(from) {
  const claim = claimSuccession(dir, { pid: process.pid, version: VERSION })
  if (!claim) {
    log('info', `${VERSION} (pid ${process.pid}): another endpoint already waits to take over 127.0.0.1:${options.port}`)
    process.exit(0)
  }
  log('info', `${NAME} ${VERSION} (pid ${process.pid}) waits for 127.0.0.1:${options.port}: ${from.version} (pid ${from.pid}) goes once its requests finish`)
  const until = Date.now() + DRAIN_MS + 2 * 60 * 1000
  let asked = Date.now()
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, RETRY_MS))
    try {
      await proxy.listen(options.port)
      claim.release()
      return
    } catch (error) {
      if (error.code !== 'EADDRINUSE') {
        claim.release()
        throw error
      }
    }
    if (!claim.held() || Date.now() > until) break
    if (Date.now() - asked > 2000) {
      asked = Date.now()
      // someone else serves the port now and isn't going: nothing to take over
      const holder = await holderOf(options.port)
      if (holder && !(holder.name === NAME && holder.leaving)) break
    }
  }
  claim.release()
  log('info', `${VERSION} (pid ${process.pid}) stopped waiting for 127.0.0.1:${options.port}`)
  process.exit(0)
}

let from
try {
  await proxy.listen(options.port)
} catch (error) {
  if (error.code !== 'EADDRINUSE') {
    log('error', `could not listen on 127.0.0.1:${options.port}: ${error.message}`)
    process.exit(1)
  }
  const other = await holderOf(options.port)
  if (other?.name !== NAME) {
    log('error', `127.0.0.1:${options.port} is taken by another program; set "port" in the plugin's options`)
    process.exit(1)
  }
  if (!other.leaving) {
    log('info', `${NAME} ${other.version} (pid ${other.pid}) already serves 127.0.0.1:${options.port}`)
    process.exit(0)
  }
  from = other
  try {
    await takeOver(other)
  } catch (failure) {
    log('error', `could not listen on 127.0.0.1:${options.port}: ${failure.message}`)
    process.exit(1)
  }
}
log('info', `${NAME} ${VERSION} (pid ${process.pid}) on 127.0.0.1:${options.port}, Google at ${options.upstream || 'invalid upstream'}` +
  (from ? `, taking over from ${from.version} (pid ${from.pid})` : ''))
fs.writeFileSync(path.join(dir, 'daemon.pid'), String(process.pid))

// Windows: takes CLOUD_CODE_URL out of HKCU\Volatile Environment if it points at this
// endpoint (winenv.mjs).
// A newer supervisor may have disabled management while this process was
// draining. Cleanup must also respect the current choice in that case.
function managesEnvironment() {
  return options.shell !== 'off' && readJSON(optionsFile, {})?.shell !== 'off'
}

async function forgetVariable() {
  if (process.platform !== 'win32' || !managesEnvironment()) return
  try {
    if (await forgetVolatile(`http://127.0.0.1:${options.port}`)) log('info', `CLOUD_CODE_URL taken out of ${VOLATILE_KEY}`)
  } catch (error) {
    log('error', `could not take CLOUD_CODE_URL out of ${VOLATILE_KEY}: ${error.message}`)
  }
}

// Takes the shell block that points at this endpoint out of the profiles, and on
// Windows the variable. The supervisor does that as soon as the row goes off, but it
// isn't there to do it when the plugin is removed and magpie's plugin host starts
// again first.
function takeOutBlocks() {
  forgetVariable()
  takeOutOfProfiles('switched off in magpie')
}

function takeOutOfProfiles(why) {
  if (process.platform === 'win32' || !managesEnvironment()) return
  const backups = path.join(dir, 'backups')
  for (const { file: profile } of managedProfiles(os.homedir(), process.env, dir, needsProfileMigration(savedOptions))) {
    try {
      if (applyBlock(profile, undefined, backups, { port: options.port })) log('info', `${why}: CLOUD_CODE_URL block taken out of ${profile}`)
    } catch (error) {
      log('error', `could not update ${profile}: ${error.message}`)
    }
  }
}

const minutes = n => `${Math.round(n / 60000)} min`

// Switched off in magpie: keep serving language servers started before, then go. The
// block goes once the row has been off for two checks in a row, or as the endpoint
// goes, whichever is first.
//
// The endpoint doesn't go with magpie: language servers started before keep their
// CLOUD_CODE_URL, so it goes on serving their Google requests, and magpie's models
// again once magpie is back. But once magpie has gone and nothing has used the endpoint
// for half an hour, Antigravity is closed as well: it goes, and takes the block (on
// Windows, the variable) out, so what starts next talks to Google directly. magpie
// puts both back when it starts again. A request still in flight (a long generation)
// keeps it.
//
// Time asleep counts neither as magpie gone nor as idle. A computer that sleeps stops
// every process, magpie's checks with it, while the clock goes on; so the first check
// after it wakes would find magpie silent for as long as it slept, and the endpoint
// would go while magpie is still there (seen on Windows: "magpie gone for 218 min"
// right after a wake, its variable taken out after magpie had started a new endpoint).
// A check that comes far later than due marks a wake, and both start over from it.
let offChecks = 0
let lastCheck = Date.now()
let woke = 0
setInterval(() => {
  const now = Date.now()
  if (now - lastCheck > CHECK_MS + SLEEP_MS) {
    woke = now
    log('info', `the computer slept for about ${minutes(now - lastCheck - CHECK_MS)}: that time counts neither as magpie gone nor as idle`)
  }
  lastCheck = now
  const idle = now - Math.max(proxy.stats.lastRequest, proxy.stats.started, woke)
  if (connected(readJSON(file, {}))) {
    offChecks = 0
    const gone = now - Math.max(proxy.stats.lastSupervisor, woke)
    if (!handingOver && proxy.inFlight === 0 && gone > GONE_MS && idle > RETIRE_MS) {
      // stop() takes the variable out on Windows
      takeOutOfProfiles('magpie gone, and the endpoint idle')
      stop(`magpie gone for ${minutes(gone)}, and nothing used the endpoint for ${minutes(idle)}`)
    }
    return
  }
  offChecks++
  if (offChecks === 2 || idle > IDLE_MS) takeOutBlocks()
  if (idle > IDLE_MS) stop('switched off in magpie, and idle')
}, CHECK_MS)
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))
