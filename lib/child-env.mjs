// Read only the environment entries each child needs. In particular, never pass
// the plugin host's provider keys or runtime overrides to another executable.
const WINDOWS = ['SystemRoot', 'windir']
const FILES = ['HOME', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE', ...WINDOWS]
const CERTS = ['SSL_CERT_FILE', 'SSL_CERT_DIR']

function pick(env, names) {
  const out = {}
  for (const name of names) {
    const value = env[name]
    if (typeof value === 'string' && value) out[name] = value
  }
  return out
}

// login shell lookup only runs getent or dscacheutil. PowerShell and reg.exe
// use Windows' system and temp folders, and the built-in PowerShell modules.
export function utilityEnv(env = process.env, platform = process.platform) {
  return pick(env, platform === 'win32'
    ? ['PATH', ...WINDOWS, 'TEMP', 'TMP', 'USERPROFILE', 'ProgramFiles', 'ProgramData', 'LOCALAPPDATA', 'APPDATA']
    : ['PATH'])
}

// Keep one spelling on Windows, where environment keys are case-insensitive.
function noProxy(env, out) {
  const value = env.NO_PROXY || env.no_proxy
  if (value) out.NO_PROXY = value
  return out
}

// Bun 1.4.2 applies HTTPS_PROXY to gateway calls even with fetch's proxy
// disabled. Give the daemon a dedicated variable which only Google uses.
export function googleProxyEnv(env) {
  return env.AGY_NATIVE_GOOGLE_PROXY || env.HTTPS_PROXY || env.https_proxy || ''
}

// The daemon also needs the shell profile locations for cleanup, and trust
// settings for the JS fallback. It is the only child given an HTTPS proxy URL.
export function daemonEnv(env = process.env, platform = process.platform) {
  const out = pick(env, [
    'PATH', ...FILES, ...CERTS, 'NODE_EXTRA_CA_CERTS', 'TZ',
    'AGY_NATIVE_STATE', 'AGY_NATIVE_DATA', 'AGY_NATIVE_PORT',
    'AGY_NATIVE_ECHO', 'AGY_NATIVE_CHECK_MS', 'AGY_NATIVE_GONE_MS', 'AGY_NATIVE_RETIRE_MS', 'AGY_NATIVE_SLEEP_MS',
  ])
  if (platform === 'win32') Object.assign(out, utilityEnv(env, platform))
  else Object.assign(out, pick(env, ['ZDOTDIR', 'XDG_CONFIG_HOME']))
  const proxy = googleProxyEnv(env)
  if (proxy) out.AGY_NATIVE_GOOGLE_PROXY = proxy
  return noProxy(env, out)
}

// The Go executable uses its own network stack and never launches a shell.
// Only its private startup frame supplies the proxy, including authentication.
export function forwarderEnv(env = process.env) {
  return noProxy(env, pick(env, [...WINDOWS, ...CERTS]))
}

// The build uses a pinned compiler and caches. It needs no provider settings,
// proxy credentials or ambient Go flags to compile the standard library.
export function buildEnv(env = process.env) {
  return pick(env, ['PATH', ...FILES, 'LOCALAPPDATA', 'APPDATA'])
}
