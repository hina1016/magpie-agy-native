// Replay the catalogue and experiment polls in either startup order. No live
// account is required, and each fixture uses its own row and loopback port.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createProxy } from '../lib/proxy.mjs'
import { inheritTeamworkModel } from '../lib/flags.mjs'
import { request } from './request.mjs'
import { tempDir } from './tempdir.mjs'

const experiments = {
  flags: [
    { name: 'orchestrator-model-roles', stringValue: JSON.stringify({ orchestrators: ['gemini-a'], executors: ['gemini-b'] }) },
    { name: 'enable-teamwork-subagent', boolValue: true },
    { name: 'disable-teamwork-forced-flash-model', boolValue: false },
    { name: 'use-aicode-mendel', boolValue: true },
    { name: 'enable-native-swarm', boolValue: true },
  ],
}
const catalogue = { models: { 'gemini-a-high': { model: 'MODEL_PLACEHOLDER_M21' } } }
const models = [
  { id: 'test/planner', efforts: ['low', 'high'] },
  { id: 'test/worker' },
]

async function fixture(t, options, google = catalogue, poll = experiments) {
  const dataDir = tempDir('agy-native-collab-')
  const stateFile = path.join(dataDir, 'row.json')
  const setModels = models => fs.writeFileSync(stateFile, JSON.stringify({ gatewayKey: 'local', gatewayUrl: 'http://127.0.0.1:9', models }))
  setModels(models)
  const proxy = createProxy({
    stateFile, dataDir, options,
    googleTransport: {
      send: async ({ pathAndQuery }) => {
        const json = pathAndQuery.endsWith('listExperiments') ? poll : google
        return { status: 200, headers: [], text: async () => JSON.stringify(json) }
      },
    },
  })
  const { port } = await proxy.listen(0)
  t.after(() => proxy.close())
  const ask = async method => (await request('http://127.0.0.1:' + port + '/v1internal:' + method, { method: 'POST', body: '{}' })).json()
  return { flags: async () => (await ask('listExperiments')).flags, catalogue: () => ask('fetchAvailableModels'), setModels }
}

test('Teamwork inheritance is opt-in and independent of Orchestrator', async t => {
  const native = await fixture(t, { orchestrator: 'off', teamwork: 'unknown' })
  assert.deepEqual(await native.flags(), experiments.flags)
  const inherit = await fixture(t, { orchestrator: 'off', teamwork: 'inherit' })
  const expected = structuredClone(experiments.flags)
  expected[2].boolValue = true
  expected[3].boolValue = false
  assert.deepEqual(await inherit.flags(), expected)
  await inherit.catalogue()
  assert.deepEqual(await inherit.flags(), expected, 'the next poll keeps the choice')
  inherit.setModels([])
  assert.deepEqual(await inherit.flags(), experiments.flags)
})

test('Teamwork leaves missing, disabled and unknown feature configurations alone', () => {
  const [, enabled, forced] = experiments.flags
  for (const flags of [[], [forced], [enabled], [{ ...enabled, boolValue: false }, forced], [enabled, { ...forced, boolValue: 'false' }]]) {
    const response = { flags }
    assert.equal(inheritTeamworkModel(response), response)
  }
})

test('Teamwork keeps the model setting across polls when the server omits Orchestrator', async t => {
  const poll = { flags: structuredClone(experiments.flags.slice(1)) }
  const row = await fixture(t, { teamwork: 'inherit' }, catalogue, poll)
  const expected = structuredClone(poll.flags)
  expected[1].boolValue = true
  expected[2].boolValue = false
  for (const value of [true, false]) {
    poll.flags[1].boolValue = value
    assert.deepEqual(await row.flags(), expected)
  }
})

test('only selectable families are offered to executors, even before the catalogue arrives', async t => {
  const row = await fixture(t, { orchestrator: 'executors', maxEntries: 1 })
  const initial = await row.flags()
  assert.deepEqual(JSON.parse(initial[0].stringValue), { orchestrators: ['gemini-a'], executors: ['gemini-b', 'magpie-test-worker'] })
  assert.equal(initial[2].boolValue, false, 'native Teamwork remains the default')
  assert.deepEqual(Object.keys((await row.catalogue()).models), ['gemini-a-high', 'magpie-test-worker'])
  assert.deepEqual(await row.flags(), initial)
  row.setModels([{ id: 'test/new' }])
  assert.deepEqual(JSON.parse((await row.flags())[0].stringValue).executors, ['gemini-b', 'magpie-test-new'])
})

test('a Google name clash leaves both roles to the entries actually added', async t => {
  const row = await fixture(t, { teamwork: 'inherit' }, { ...catalogue, groupedModels: { 'magpie-test-planner': {} } })
  const raw = await row.catalogue()
  assert.deepEqual(Object.keys(raw.models), ['gemini-a-high', 'magpie-test-worker'])
  const flags = await row.flags()
  assert.deepEqual(JSON.parse(flags[0].stringValue), {
    orchestrators: ['gemini-a', 'magpie-test-worker'], executors: ['gemini-b', 'magpie-test-worker'],
  })
  assert.equal(flags[2].boolValue, true)
  assert.equal(flags[3].boolValue, false)
  assert.deepEqual(flags[4], experiments.flags[4])
})
