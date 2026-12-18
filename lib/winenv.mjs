// CLOUD_CODE_URL for Antigravity on Windows, where its app reads no shell profile: it
// hands its language server the environment it was itself started with, which
// Explorer builds from the registry. So there the plugin keeps the variable in
// HKCU\Volatile Environment, set only while its own endpoint answers on the port (the
// supervisor asks it each check) and taken out once the endpoint is gone or the row
// is off. Windows empties that key at every sign-out, so nothing of it outlives a
// restart. Programs started from then on get it (from Explorer, and new tabs of
// Windows Terminal); those already running keep what they had, as with a shell
// profile.
//
// Checked on GitHub's windows-latest (test/platform/windows-env.ps1): the key is
// volatile, a value written there reaches a program Explorer starts and is gone from
// the next one once taken out, and HKCU\Environment, which setx writes, is untouched.
import path from 'node:path'
import { execFile } from 'node:child_process'
import { utilityEnv } from './child-env.mjs'

export const VARIABLE = 'CLOUD_CODE_URL'
export const KEY = 'HKCU\\Volatile Environment'

// By full path: the plugin host's PATH is magpie's, not a terminal's.
export function system32(file, env = process.env) {
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', file)
}

function run(file, args, timeout) {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout, env: utilityEnv() }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

// The value there now, '' when there is none.
export async function readVolatile() {
  const { stdout } = await run(system32('reg.exe'), ['query', KEY, '/v', VARIABLE], 15000)
  return new RegExp(`^\\s*${VARIABLE}\\s+REG_(?:EXPAND_)?SZ\\s+(.*?)\\s*$`, 'm').exec(stdout)?.[1] ?? ''
}

// Sets the value to a URL on 127.0.0.1, or takes it out (url ''), then tells running
// programs that the environment changed (WM_SETTINGCHANGE "Environment"), as setx
// does. .NET sends that after any write to the user's variables, so the script makes
// one that changes nothing: deleting a variable no one has.
export async function writeVolatile(url) {
  if (url && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error(`not a URL on 127.0.0.1: ${url}`)
  const change = url
    ? `Set-ItemProperty -LiteralPath 'HKCU:\\Volatile Environment' -Name ${VARIABLE} -Value '${url}'`
    : `Remove-ItemProperty -LiteralPath 'HKCU:\\Volatile Environment' -Name ${VARIABLE} -ErrorAction SilentlyContinue`
  const announce = "[Environment]::SetEnvironmentVariable('AGY_NATIVE_NO_SUCH_VARIABLE', $null, 'User')"
  const { error, stderr } = await run(system32(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${change}; ${announce}`], 60000)
  if (error) throw new Error(stderr.trim() || error.message)
}

export const volatileEnv = { read: readVolatile, write: writeVolatile }

// Takes the value out if it is `url` (an endpoint's own), and says whether it did.
export async function forgetVolatile(url, env = volatileEnv) {
  if ((await env.read()) !== url) return false
  await env.write('')
  return true
}
