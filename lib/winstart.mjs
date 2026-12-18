// Windows: starts the endpoint outside magpie's job object. magpie runs its plugin
// host, and whatever the host starts, in a job that kills every process in it once the
// job closes, and lets none break away: each time magpie quits, or restarts the host
// (a plugin added, updated or switched), the endpoint would be killed with it, before
// it could take CLOUD_CODE_URL out of the user's environment. A process WMI starts
// (Win32_Process.Create) is a child of WMI's own host, in no job of the caller's, and
// runs as the same user in the same session. Its window is hidden (ShowWindow 0).
// A short list of variables replaces the default user environment WMI would build.
//
// Checked on Windows 11 with magpie 0.1.5356 and Windows PowerShell 5.1: the process
// is in no job, in the user's session, and outlives the plugin host's job.
import path from 'node:path'
import { execFile } from 'node:child_process'
import { system32 } from './winenv.mjs'
import { daemonEnv, utilityEnv } from './child-env.mjs'

// One argument as the C runtime reads it back from a command line.
export function quoteArg(arg) {
  const s = String(arg)
  if (s && !/[\s"]/.test(s)) return s
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

// The script is constant. Carry the command, folder and selected daemon variables
// as UTF-8 data on stdin, away from PowerShell's arguments and environment.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)',
  '  $launch = $reader.ReadLine() | ConvertFrom-Json',
  '  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = [string[]]$launch.variables }',
  '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launch.line; CurrentDirectory = $launch.dir; ProcessStartupInformation = $startup }',
  "  if ($r.ReturnValue -ne 0) { 'error ' + $r.ReturnValue; exit 1 }",
  "  'pid ' + $r.ProcessId",
  '} catch {',
  '  exit 1',
  '}',
].join('\n')

// Starts `file args` that way, with `env` and in `cwd`, and resolves with its pid.
export function startOutsideJob(file, args, { env = process.env, cwd, run = execFile, timeout = 60000 } = {}) {
  const line = [file, ...args].map(quoteArg).join(' ')
  const powershell = system32(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe'), env)
  const variables = Object.entries(daemonEnv(env, 'win32')).map(([key, value]) => key + '=' + value)
  const launch = JSON.stringify({ line, dir: cwd || path.win32.dirname(file), variables })
  return new Promise((resolve, reject) => {
    const child = run(powershell, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      windowsHide: true, timeout, env: utilityEnv(env, 'win32'),
    }, (error, stdout) => {
      const said = String(stdout ?? '').trim()
      const pid = Number(/^pid (\d+)$/m.exec(said)?.[1])
      if (!error && pid > 0) return resolve(pid)
      const code = /^error (\d+)$/m.exec(said)?.[1]
      reject(new Error(code ? `Win32_Process.Create returned ${code}` : 'no process id from Win32_Process.Create'))
    })
    child.stdin.on('error', () => reject(new Error('could not send Windows startup configuration')))
    child.stdin.end(launch + '\n')
  })
}
