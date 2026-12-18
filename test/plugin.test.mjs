// The parts magpie loads: the agent row (agent.js, run in magpie's own engine),
// the plugin entry (index.mjs, run in its Bun host) and the package fields.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { agent, connect } from '../agent.js'
import * as entry from '../index.mjs'
import { VERSION, localStamp } from '../lib/paths.mjs'

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

test('the agent row writes the local address and models without a gateway key', () => {
  assert.equal(agent.id, 'agy-native')
  assert.equal(agent.config, '~/.config/magpie/agy-native.json')
  assert.equal(agent.format, 'json')
  assert.equal('model' in agent, false, 'models are picked in Antigravity, so the row has no model field')
  const out = connect({
    gateway: { url: 'http://127.0.0.1:3425', v1: 'http://127.0.0.1:3425/v1', key: 'mk-agent' },
    models: [{ id: 'acme/gpt-6.2-sol', name: 'GPT-6.2 Sol', context: 922000, output: 128000, images: true, efforts: ['low'], pricing: { prompt: '0.1' }, native_endpoints: [] }],
  })
  assert.deepEqual(out, {
    enabled: true,
    gatewayUrl: 'http://127.0.0.1:3425',
    models: [{ id: 'acme/gpt-6.2-sol', name: 'GPT-6.2 Sol', context: 922000, output: 128000, images: true, efforts: ['low'] }],
  })
  assert.deepEqual(connect({ gateway: { url: 'http://localhost:3425' } }).models, [])
})

test('agent.js uses nothing magpie’s engine lacks', () => {
  const source = read('agent.js')
  assert.doesNotMatch(source, /^\s*import\s/m)
  assert.doesNotMatch(source, /\brequire\(|\bprocess\.|\bsetTimeout\(|\bfetch\(/)
})

test('the entry exports the plugin function alone, which serves no provider', () => {
  const exported = Object.entries(entry)
  assert.equal(exported.length, 1)
  assert.equal(typeof exported[0][1], 'function')
})

test('package.json declares the agent and the entry', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.version, VERSION)
  assert.equal(pkg.main, './index.mjs')
  assert.equal(pkg.magpie.agent, './agent.js')
  for (const file of ['index.mjs', 'agent.js', 'daemon.mjs', 'native/']) assert.ok(pkg.files.includes(file))
})

test("the plugin's icon is icon.svg, in the form magpie takes", () => {
  const pkg = JSON.parse(read('package.json'))
  const svg = fs.readFileSync(new URL('../icon.svg', import.meta.url))
  assert.equal(pkg.magpie.icon, 'data:image/svg+xml;base64,' + svg.toString('base64'))
  assert.ok(pkg.magpie.icon.length < 1024 * 1024, 'magpie takes an icon of 1 MB at most')
  assert.ok(pkg.files.includes('icon.svg'))
  assert.equal(agent.icon, pkg.magpie.icon, "the agent row's picture is the same, given in agent.js since a row takes none from package.json")
})

test('the log is stamped in local time', () => {
  assert.equal(localStamp(new Date(2026, 10, 29, 15, 7, 3, 9)), '2026-11-29 15:07:03.009')
})
