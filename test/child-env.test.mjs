// Each child gets its own allowlist. A forbidden read fails even when a value
// would have been deleted before launch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildEnv, daemonEnv, forwarderEnv, utilityEnv } from '../lib/child-env.mjs'
import { proxyFrom } from '../lib/upstream.mjs'

function source(values) {
  return new Proxy(values, {
    ownKeys() { throw new Error('environment was enumerated') },
    get(object, key) {
      if (/KEY|TOKEN|SECRET|PASS|OPTIONS|MODULEPATH|^HTTP_PROXY$|^http_proxy$/.test(key)) throw new Error('unrelated read: ' + key)
      return object[key]
    },
  })
}

const dirs = { HOME: '/home/example', TMPDIR: '/tmp/example', PATH: '/bin' }
const certs = { SSL_CERT_FILE: '/local/root.pem', SSL_CERT_DIR: '/local/trust' }
const profiles = { ZDOTDIR: '/zsh', XDG_CONFIG_HOME: '/config' }
const proxy = { AGY_NATIVE_GOOGLE_PROXY: 'http://proxy.invalid', NO_PROXY: 'bypass.invalid' }
const tests = { AGY_NATIVE_STATE: '/test/state', AGY_NATIVE_DATA: '/test/data', AGY_NATIVE_PORT: '52341', AGY_NATIVE_CHECK_MS: '100' }
const env = source({
  ...dirs, ...certs, ...profiles, HTTPS_PROXY: proxy.AGY_NATIVE_GOOGLE_PROXY, NO_PROXY: proxy.NO_PROXY,
  ...tests, NODE_EXTRA_CA_CERTS: '/custom.pem',
  https_proxy: 'http://other.invalid', no_proxy: 'other.invalid', HTTP_PROXY: 'http://unneeded.invalid',
  AGY_NATIVE_TEST_MARK: 'unrelated', GOFLAGS: 'unrelated', CLOUD_CODE_URL: 'unused', SSH_AUTH_SOCK: 'unrelated',
  NODE_OPTIONS: 'unrelated', BUN_OPTIONS: 'unrelated', OPENAI_API_KEY: 'unrelated', AGY_NATIVE_TOKEN: 'unrelated',
})

test('daemon retains only its own settings, shell locations, trust and selected proxy', () => {
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(daemonEnv(env, platform), { ...dirs, ...certs, ...profiles, ...proxy, ...tests, NODE_EXTRA_CA_CERTS: '/custom.pem' })
  }
  assert.deepEqual(daemonEnv({ https_proxy: 'http://proxy.invalid', no_proxy: 'bypass.invalid' }), proxy)
  assert.equal(proxyFrom('', daemonEnv(env)), 'http://proxy.invalid/')
  assert.deepEqual(daemonEnv(daemonEnv(env, 'win32'), 'win32'), daemonEnv(env, 'win32'), 'WMI preserves the dedicated setting')
})

test('the forwarder, shell lookup and compiler each use a narrower environment', () => {
  assert.deepEqual(forwarderEnv(env), { ...certs, NO_PROXY: proxy.NO_PROXY })
  assert.deepEqual(utilityEnv(env, 'linux'), { PATH: '/bin' })
  assert.deepEqual(buildEnv(env), dirs)
})

test('Windows utilities get their system paths with no credentials or daemon state', () => {
  const system = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Example', TEMP: 'C:\\tmp', PATH: 'C:\\bin' }
  const windows = source({ ...system, ...tests, ...profiles, ...proxy, PSModulePath: 'unused', SSH_AUTH_SOCK: 'unrelated' })
  assert.deepEqual(utilityEnv(windows, 'win32'), system)
  assert.deepEqual(daemonEnv(windows, 'win32'), { ...system, ...tests, ...proxy })
  assert.deepEqual(forwarderEnv(windows), { SystemRoot: system.SystemRoot, NO_PROXY: proxy.NO_PROXY })
})
