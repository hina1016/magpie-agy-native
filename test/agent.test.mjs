// The same gateway rules apply when magpie writes the row and the endpoint reads it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from '../agent.js'
import { connected, gatewayOf } from '../lib/paths.mjs'

function unexpectedKey() {
  assert.fail('the gateway key was read')
}

test('ordinary loopback never reads or saves a key, including on an old state file', () => {
  for (const url of ['http://127.0.0.1:3425', 'https://LOCALHOST:1234/', 'http://127.1.2.3',
    'http://[::1]:3425', 'https://[0:0:0:0:0:0:0:1]', 'http://[::ffff:7f00:1]:3425']) {
    const gateway = Object.defineProperty({ url }, 'key', { get: unexpectedKey })
    const row = connect({ gateway })
    assert.deepEqual(row, { enabled: true, gatewayUrl: url, models: [] })
    assert.equal(connected(row), true, url)
    const old = Object.defineProperty({ gatewayUrl: url }, 'gatewayKey', { get: unexpectedKey })
    assert.deepEqual(gatewayOf(old), { gatewayUrl: url })
    assert.equal(connected(old), true, url)
    assert.equal(connected({ ...row, enabled: false }), false)
  }
})

test('non-loopback gateways including WSL hosts require the supplied key', () => {
  for (const url of ['http://172.17.32.1:3425', 'https://magpie.example', 'https://[2001:db8::1]:3425/', 'http://localhost.example:3425', 'http://127.0.0.1.example']) {
    const row = connect({ gateway: { url, key: 'test-key' } })
    assert.deepEqual(row, { enabled: true, gatewayUrl: url, gatewayKey: 'test-key', models: [] })
    assert.deepEqual(gatewayOf(row), { gatewayUrl: url, gatewayKey: 'test-key' })
    assert.equal(connected(row), true)
    for (const key of [undefined, '', 42, ' ', 'bad\r\nheader']) {
      assert.throws(() => connect({ gateway: { url, key } }), /gateway/)
      assert.equal(connected({ gatewayUrl: url, gatewayKey: key }), false)
    }
  }
})

test('invalid gateway addresses fail before reading a key or using the state', () => {
  for (const url of [undefined, 42, '', 'http://', 'file:///tmp', '127.0.0.1:3425',
    'http://localhost@remote.example', 'http://user:pass@localhost', 'http://@localhost',
    'http://localhost:0', 'http://localhost:65536', 'http://127.0.0.1:3425/path',
    'http://localhost?query', 'http://localhost/#fragment', 'http://localhost\\remote',
    'http://local\nhost', 'http://%31%32%37.0.0.1', 'http://0.0.0.0', 'http://[::]',
    'http://127.1', 'http://0177.0.0.1', 'http://0x7f000001', 'http://127.0.0.256',
    'http://[::1::2]', 'http://[::ffff:0:0]', 'http://[bad]', 'http://host..example', 'http://.example']) {
    const gateway = Object.defineProperty({ url }, 'key', { get: unexpectedKey })
    assert.throws(() => connect({ gateway }), /gateway address/)
    assert.equal(connected({ enabled: true, gatewayUrl: url, gatewayKey: 'test-key' }), false)
  }
  assert.equal(connected(null), false)
})
