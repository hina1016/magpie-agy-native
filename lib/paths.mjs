// What the supervisor and the endpoint share: the plugin's name and version, its
// routes, where its files are, the row's options with their defaults, and the log.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHmac } from 'node:crypto'
import { googleProxyEnv } from './child-env.mjs'
import { gatewayConfig } from '../agent.js'

export const NAME = 'magpie-agy-native'
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
export const DEFAULT_PORT = 47390
export const DEFAULT_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com'
export const HEALTH_PATH = '/__agy-native/health'
export const EXIT_PATH = '/__agy-native/exit'
export const HANDOVER_PATH = '/__agy-native/handover'
// Sent with the supervisor's health checks: an endpoint that hasn't had one for a
// while knows magpie is gone (daemon.mjs).
export const SUPERVISOR_HEADER = 'x-agy-native-supervisor'

// The file magpie writes when the agent row is switched on (agent.js `config`),
// and the folder the plugin keeps its own files in. Overridable for tests.
export function stateFile(env = process.env, home = os.homedir()) {
  return env.AGY_NATIVE_STATE || path.join(home, '.config', 'magpie', 'agy-native.json')
}

export function dataDir(env = process.env, home = os.homedir()) {
  return env.AGY_NATIVE_DATA || path.join(home, '.config', 'magpie', 'agy-native')
}

export function readJSON(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return value ?? fallback
  } catch {
    return fallback
  }
}

// Puts tmp in file's place. On Windows a file another program holds open for a moment
// (an antivirus scan, the search indexer) can't be replaced then, so it is tried again
// for up to a second; tmp is deleted if it still can't be.
export function replaceFile(tmp, file, platform = process.platform) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (error) {
      if (platform !== 'win32' || attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        fs.rmSync(tmp, { force: true })
        throw error
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}

export function writeJSON(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode })
  replaceFile(tmp, file)
}

// Only these Google services may receive the client's login headers. Loopback
// origins allow local fixtures without authentication (checked in proxy.mjs).
const CLOUD_CODE = new Set([
  DEFAULT_UPSTREAM, 'https://cloudcode-pa.googleapis.com',
  'https://daily-cloudcode-pa.sandbox.googleapis.com', 'https://autopush-cloudcode-pa.sandbox.googleapis.com',
])

export function isCloudCode(origin) {
  return CLOUD_CODE.has(origin)
}

function upstreamOf(value = DEFAULT_UPSTREAM) {
  if (typeof value !== 'string') return null
  const origin = value.trim().replace(/\/$/, '')
  if (isCloudCode(origin)) return origin
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/.test(origin) && Number(origin.split(':').pop()) < 65536) return origin
  return null
}

// Let a supervisor notice a change, even if only the proxy password changed.
// The health reply exposes neither the settings nor a public password hash.
export function optionsKey(options, token, env = process.env) {
  if (!token) return undefined
  const proxy = options.proxy || googleProxyEnv(env)
  const noProxy = env.NO_PROXY || env.no_proxy || ''
  return createHmac('sha256', token).update(JSON.stringify({ ...options, proxy, noProxy })).digest('hex')
}

// The options the plugin's row in magpie sets, with their defaults.
export function optionsOf(raw = {}) {
  const port = Number(raw.port)
  const maxEntries = Number(raw.maxEntries)
  return {
    port: Number.isInteger(port) && port > 1024 && port < 65536 ? port : DEFAULT_PORT,
    upstream: upstreamOf(raw.upstream),
    proxy: typeof raw.proxy === 'string' && /[\x00-\x1f\x7f]/.test(raw.proxy) ? 'invalid-proxy'
      : typeof raw.proxy === 'string' ? raw.proxy.trim() : '',
    maxEntries: Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : undefined,
    apiProvider: typeof raw.apiProvider === 'string' && /^API_PROVIDER_[A-Z_]+$/.test(raw.apiProvider) ? raw.apiProvider : undefined,
    // "all": every interactive shell gets CLOUD_CODE_URL, so agy in a terminal is
    // served too; "app": only the environment Antigravity's app reads; "off": none.
    shell: ['all', 'app', 'off'].includes(raw.shell) ? raw.shell : 'all',
    backupProfiles: raw.backupProfiles === true,
    // Which Orchestrator roles magpie's models are offered for: both the orchestrator
    // (planner) and the executors, executors only, or neither.
    orchestrator: ['both', 'executors', 'off'].includes(raw.orchestrator) ? raw.orchestrator : 'both',
    // This choice affects every Teamwork parent, including Google's own models.
    teamwork: raw.teamwork === 'inherit' ? 'inherit' : 'native',
  }
}

export function gatewayOf(state) {
  if (!state || state.enabled === false) return
  return gatewayConfig(state.gatewayUrl, () => state.gatewayKey)
}

export function connected(state) {
  return Boolean(gatewayOf(state))
}

// Local time, as the user reads it beside Antigravity's own logs.
export function localStamp(date = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

export function makeLogger(dir, { echo = false } = {}) {
  const file = path.join(dir, 'daemon.log')
  return (level, message) => {
    const line = `${localStamp()} ${level} ${message}\n`
    if (echo) process.stderr.write(line)
    try {
      fs.mkdirSync(dir, { recursive: true })
      try {
        if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + '.1')
      } catch {}
      fs.appendFileSync(file, line, { mode: 0o600 })
    } catch {}
  }
}
