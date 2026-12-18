// The marked block in the user's shell profiles that points Antigravity at the
// plugin's endpoint, on macOS and Linux. (Windows has no such profile for the app to
// read: there the variable goes into the user's environment instead, winenv.mjs.)
//
// Antigravity's app starts its language server with the environment of the user's
// login shell, read again at every start (`$SHELL -ilc env`, with
// ANTIGRAVITY_RESOLVING_ENVIRONMENT=1 set), so CLOUD_CODE_URL set there reaches it
// without touching the app. The block sets it only while the plugin's own endpoint
// answers on the port, as its health reply names it: with the endpoint down, or
// another program on the port, Antigravity goes straight to Google as before, and its
// Google token goes to no one else. It asks with curl, or with wget where there is no
// curl (a Ubuntu desktop comes with wget only), and never through a proxy, as the
// endpoint is on this computer.
//
// Taking the block out puts the profile back as it was: the block is added after one
// line break and taken out with it, and a profile the plugin made is deleted again
// once nothing else is in it.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { NAME, HEALTH_PATH, readJSON, replaceFile } from './paths.mjs'
import { utilityEnv } from './child-env.mjs'

export const BEGIN = '# >>> magpie agy-native >>>'
export const END = '# <<< magpie agy-native <<<'
const NOTE = [
  '# Added by the magpie plugin magpie-agy-native, and taken out when its row is switched off:',
  "# Antigravity and agy reach Google through its local endpoint, which adds magpie's models to their list.",
]
// In the endpoint's health reply, and in no other program's.
const MARK = `"name":"${NAME}"`

// sh: the reply is matched with `case`, not piped to grep, so a profile that sets
// pipefail doesn't make the check fail; fish, which has no pipefail, matches it with
// its own `string match`, so needs no grep. `command` skips an alias or function of
// the same name. With scope "all" the block acts in interactive shells only: a
// desktop session also reads ~/.profile when it starts, and what it exported then
// would reach every program, long after the endpoint went.
export function blockFor(kind, port, scope = 'all') {
  const url = `http://127.0.0.1:${port}`
  const curl = `command curl -fsS -m 1 --noproxy '*' ${url}${HEALTH_PATH} 2>/dev/null`
  const wget = `command wget -qO- -T 1 -t 1 --no-proxy ${url}${HEALTH_PATH} 2>/dev/null`
  if (kind === 'fish') {
    const when = scope === 'app' ? 'set -q ANTIGRAVITY_RESOLVING_ENVIRONMENT' : 'status is-interactive'
    return [BEGIN, ...NOTE,
      `if ${when}; and begin`,
      `        command -q curl; and ${curl}`,
      `        or begin; command -q wget; and ${wget}; end`,
      `    end | string match -q -- '*${MARK}*'`,
      `    set -gx CLOUD_CODE_URL ${url}`,
      'end', END, ''].join('\n')
  }
  const ask = [
    `  case "$(${curl} ||`,
    `    ${wget})" in`,
    `    *'${MARK}'*) export CLOUD_CODE_URL=${url} ;;`,
    '  esac',
  ]
  if (scope === 'app') {
    return [BEGIN, ...NOTE, 'if [ -n "${ANTIGRAVITY_RESOLVING_ENVIRONMENT-}" ]; then', ...ask, 'fi', END, ''].join('\n')
  }
  return [BEGIN, ...NOTE, 'case $- in', '*i*)', ...ask, '  ;;', 'esac', END, ''].join('\n')
}

function exists(file) {
  try {
    fs.accessSync(file)
    return true
  } catch {
    return false
  }
}

// The user's login shell as Antigravity finds it: $SHELL, else the user's entry in the
// user database. Bun's os.userInfo() doesn't read that database: without $SHELL (magpie
// started by a service, or in a container) it says the shell is "unknown".
export function loginShellOf(env = process.env, { platform = process.platform, uid = process.getuid?.(), run = execFileSync, passwd = '/etc/passwd' } = {}) {
  if (env.SHELL) return env.SHELL
  if (platform === 'win32' || uid === undefined) return ''
  const ask = (file, args) => {
    try {
      return String(run(file, args, { env: utilityEnv(env, platform), encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }))
    } catch {
      return ''
    }
  }
  const fromEntry = line => {
    const shell = line?.trim().split(':')[6] || ''
    return shell.startsWith('/') ? shell : ''
  }
  if (platform === 'darwin') {
    return ask('/usr/bin/dscacheutil', ['-q', 'user', '-a', 'uid', String(uid)]).match(/^shell:\s*(\/\S*)/m)?.[1] || ''
  }
  // getent also asks LDAP and the like; /etc/passwd where there is no getent.
  const entry = ask('getent', ['passwd', String(uid)])
  if (entry) return fromEntry(entry)
  try {
    return fromEntry(fs.readFileSync(passwd, 'utf8').split('\n').find(line => line.split(':')[2] === String(uid)))
  } catch {
    return ''
  }
}

// The profiles the shells read: the login shell's, for Antigravity, and any other
// shell's whose profile is there. On Linux a terminal starts bash as a non-login
// shell, which reads only ~/.bashrc, so with scope "all" that gets the block as well.
// None on Windows, where Antigravity reads no shell profile.
export function profilesFor(home, loginShell = '', env = process.env, { platform = process.platform, scope = 'all' } = {}) {
  if (platform === 'win32') return []
  const shell = path.basename(loginShell)
  const out = []
  const zshrc = path.join(env.ZDOTDIR || home, '.zshrc')
  if (shell === 'zsh' || exists(zshrc)) out.push({ file: zshrc, kind: 'sh' })
  const bashProfiles = ['.bash_profile', '.bash_login', '.profile'].map(f => path.join(home, f))
  const bash = bashProfiles.find(exists)
  if (shell === 'bash' || exists(bashProfiles[0])) {
    out.push({ file: bash || bashProfiles[0], kind: 'sh' })
    if (platform !== 'darwin' && scope === 'all') out.push({ file: path.join(home, '.bashrc'), kind: 'sh' })
  }
  const fish = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish', 'config.fish')
  if (shell === 'fish' || exists(fish)) out.push({ file: fish, kind: 'fish' })
  return out
}

// Every profile a block may have been written to, to take it out of.
export function allProfiles(home, env = process.env) {
  return [
    { file: path.join(env.ZDOTDIR || home, '.zshrc'), kind: 'sh' },
    ...['.bash_profile', '.bash_login', '.profile', '.bashrc'].map(f => ({ file: path.join(home, f), kind: 'sh' })),
    { file: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish', 'config.fish'), kind: 'fish' },
  ]
}

// Keep only basenames, never contents or arbitrary paths. Older installations
// did not record them and need one pass to find their existing blocks.
export const PROFILE_LIST = 'profiles.json'
export function needsProfileMigration(saved) {
  // Versions before 0.1.17 always saved a port but had no backup preference.
  return Number.isInteger(saved?.port) && saved.shell !== 'off' && !Object.hasOwn(saved, 'backupProfiles')
}

export function managedProfiles(home, env, dir, legacy = false) {
  const names = readJSON(path.join(dir, PROFILE_LIST), null)
  if (Array.isArray(names)) return allProfiles(home, env).filter(p => names.includes(path.basename(p.file)))
  return legacy ? allProfiles(home, env) : []
}

// Each whole block in the text, as [start, end): from the start of its BEGIN line to
// the end of its END line, line break included. A BEGIN line left without its END
// isn't part of the block that follows it.
function blockRanges(text) {
  const ranges = []
  let open = -1
  for (let start = 0; start < text.length;) {
    const lineEnd = text.indexOf('\n', start)
    const next = lineEnd < 0 ? text.length : lineEnd + 1
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd).trim()
    if (line === BEGIN) {
      open = start
    } else if (line === END && open >= 0) {
      ranges.push([open, next])
      open = -1
    }
    start = next
  }
  return ranges
}

// The text without text[start, end), and without the line break the block was added
// after (withBlock) when nothing follows the block or that break makes an empty line.
// Anything put after the block keeps the line it is on.
function cut(text, start, end) {
  const before = text.slice(0, start)
  const after = text.slice(end)
  if (!before.endsWith('\n')) return before + after
  if (!after || before.endsWith('\n\n')) return before.slice(0, -1) + after
  return before + after
}

function pointsAt(block, port) {
  return new RegExp(`http://127\\.0\\.0\\.1:${port}(?![0-9])`).test(block)
}

// The text without the block, or with `port`, without only a block that points at
// that port.
export function withoutBlock(text, port) {
  let out = text
  for (const [start, end] of blockRanges(text).reverse()) {
    if (port === undefined || pointsAt(text.slice(start, end), port)) out = cut(out, start, end)
  }
  return out
}

// The text with the block: rewritten where it is, or added after one line break,
// which leaves an empty line before it when the text ends with a line break.
export function withBlock(text, block) {
  if (!block) return withoutBlock(text)
  const ranges = blockRanges(text)
  if (!ranges.length) return text ? `${text}\n${block}` : block
  let out = text
  for (const [start, end] of ranges.slice(1).reverse()) out = cut(out, start, end)
  const [start, end] = ranges[0]
  return out.slice(0, start) + block + out.slice(end)
}

// Writes the block into a profile, or takes it out (block undefined; with `port`, only
// a block that points at that port). A profile that is a link is written where it
// points. A profile the plugin creates gets an empty marker for removal. Copying a
// user's existing profile, which may hold secrets, requires a separate opt-in.
export function applyBlock(file, block, backupDir, { port, backup = false } = {}) {
  let real = file
  try {
    real = fs.realpathSync(file)
  } catch {}
  let before = ''
  let mode = 0o644
  let made = false
  try {
    before = fs.readFileSync(real, 'utf8')
    mode = fs.statSync(real).mode & 0o777
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!block) return false
    made = true
  }
  const after = block ? withBlock(before, block) : withoutBlock(before, port)
  if (after === before) return false
  const name = `${path.basename(real).replace(/^\.+/, '')}.${path.basename(path.dirname(real))}`
  const madeMark = backupDir && path.join(backupDir, `${name}.made-by-agy-native`)
  if (!block && !after && madeMark && exists(madeMark)) {
    fs.rmSync(real, { force: true })
    fs.rmSync(madeMark, { force: true })
    return true
  }
  if (backup && backupDir && before && block && !blockRanges(before).length) {
    const copy = path.join(backupDir, `${name}.before-agy-native`)
    if (!exists(copy)) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(copy, before, { flag: 'wx', mode: 0o600 })
    }
  }
  if (made && madeMark) {
    fs.mkdirSync(backupDir, { recursive: true })
    fs.writeFileSync(madeMark, '', { mode: 0o600 })
  }
  fs.mkdirSync(path.dirname(real), { recursive: true })
  const tmp = `${real}.agy-native.${process.pid}.tmp`
  fs.writeFileSync(tmp, after, { mode })
  replaceFile(tmp, real)
  return true
}
