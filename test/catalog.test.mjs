import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeModel, groupsFor, resolveVariant, slugOf } from '../lib/models.mjs'
import { injectCatalogue, DEFAULT_API_PROVIDER, CAPPED_API_PROVIDERS } from '../lib/catalog.mjs'
import { PlaceholderPool, BAND } from '../lib/placeholders.mjs'
import { injectRoles, roleIds, keepMendelOnCloudCode } from '../lib/flags.mjs'
import { tempDir } from './tempdir.mjs'

const tmp = () => tempDir('agy-native-catalog-')
const pool = () => new PlaceholderPool(path.join(tmp(), 'placeholders.json'))
const numberOf = entry => Number(entry.model.slice('MODEL_PLACEHOLDER_M'.length))

function googleCatalogue() {
  return {
    models: {
      'gemini-4-neon-low': { displayName: 'Gemini 4 Neon (Low)', model: 'MODEL_PLACEHOLDER_M534', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', maxTokens: 1048576 },
      'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M1200', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' },
      'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM' },
    },
    groupedModels: { 'gemini-4-neon': { displayName: 'Gemini 4 Neon' } },
    agentModelSorts: [
      { displayName: 'Other', groups: [{ modelIds: ['gpt-oss-120b-medium'] }] },
      { displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-low', 'gemini-4-neon-high'] }, { modelIds: ['x'] }] },
    ],
    defaultAgentModelId: 'gemini-4-neon-high',
  }
}

const MODELS = [
  { id: 'acme/gpt-6.2-sol', name: 'GPT-6.2 Sol', context: 922000, output: 128000, images: true, efforts: ['low', 'high', 'xhigh'] },
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', context: 1048576, output: 65536, images: false, efforts: [] },
  { id: 'acme/auto/gemini-tts', name: 'TTS', context: 8192, output: 8192, efforts: [] },
]

test('normalizeModel reads the agent connect shape and /v1/models shape', () => {
  assert.deepEqual(normalizeModel(MODELS[0]), { id: 'acme/gpt-6.2-sol', name: 'GPT-6.2 Sol', context: 922000, output: 128000, images: true, efforts: ['low', 'high', 'xhigh'] })
  assert.deepEqual(normalizeModel({
    id: 'acme/grok-4.7', display_name: 'Grok 4.7', context_window: 500000, max_output_tokens: 500000,
    reasoning_levels: ['low', 'high'], modalities: { input: ['text', 'image'] },
  }), { id: 'acme/grok-4.7', name: 'Grok 4.7', context: 500000, output: 500000, images: true, efforts: ['low', 'high'] })
  assert.equal(normalizeModel({ name: 'no id' }), undefined)
})

test('groupsFor makes one family per model, one variant per level, and skips speech-sized models', () => {
  const [sol, deepseek, ...rest] = groupsFor(MODELS)
  assert.equal(rest.length, 0)
  assert.equal(sol.group, 'magpie-acme-gpt-6.2-sol')
  assert.deepEqual(sol.variants.map(v => v.id), ['magpie-acme-gpt-6.2-sol-low', 'magpie-acme-gpt-6.2-sol-high', 'magpie-acme-gpt-6.2-sol-xhigh'])
  assert.equal(sol.variants[2].label, 'GPT-6.2 Sol · acme (Extra High)')
  assert.deepEqual(deepseek.variants, [{ id: 'magpie-deepseek-deepseek-v4-pro', effort: '', label: 'DeepSeek V4 Pro · deepseek' }])
})

test("groupsFor keeps magpie's own label when it names the provider", () => {
  const [grok] = groupsFor([{ id: 'acme/grok-4.7', name: "Grok 4.7 · Acme's API", context: 500000, efforts: ['high'] }])
  assert.equal(grok.label, "Grok 4.7 · Acme's API")
  assert.equal(grok.variants[0].label, "Grok 4.7 · Acme's API (High)")
})

test('groupsFor gives colliding models distinct, stable ids', () => {
  const a = groupsFor([{ id: 'a/b-c', name: 'one' }, { id: 'a-b/c', name: 'two' }])
  const b = groupsFor([{ id: 'a-b/c', name: 'two' }, { id: 'a/b-c', name: 'one' }])
  const ids = families => Object.fromEntries(families.map(f => [f.ref, f.group]))
  assert.deepEqual(ids(a), ids(b))
  assert.notEqual(ids(a)['a/b-c'], ids(a)['a-b/c'])
  assert.equal(slugOf('Acme/GPT 6.2_Sol'), 'acme-gpt-6.2-sol')
})

test('changing model filters never transfers an id or its saved number to a colliding ref', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const original = { id: 'acme/model_a', name: 'Display name only' }
  const other = { id: 'acme/model-a' }
  const id = 'magpie-acme-model-a'
  // Before the plugin recorded id owners, the file held only the entry numbers.
  fs.writeFileSync(file, JSON.stringify({ v: 1, bindings: { [id]: { n: 1378, seen: '2026-11-29' } } }))
  const load = models => {
    const p = new PlaceholderPool(file)
    const groups = groupsFor(models, p)
    return { groups, ...injectCatalogue(googleCatalogue(), groups, p) }
  }
  const first = load([original])
  assert.equal(numberOf(first.catalogue.models[id]), 1378)
  const swapped = load([other])
  const [second] = swapped.added
  assert.notEqual(second, id)
  assert.notEqual(numberOf(swapped.catalogue.models[second]), 1378)
  assert.equal(resolveVariant(id, swapped.groups), undefined, 'the old choice is unavailable while hidden')
  for (const models of [[other, original], [original, other]]) {
    const back = load(models)
    assert.equal(resolveVariant(id, back.groups).ref, original.id)
    assert.equal(resolveVariant(second, back.groups).ref, other.id)
    assert.equal(numberOf(back.catalogue.models[id]), 1378)
    assert.equal(back.catalogue.models[second].model, swapped.catalogue.models[second].model)
  }
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /acme\/model|Display name only/)
})

test('a model named like a reasoning variant cannot take its id, in either order', () => {
  const model = { id: 'acme/solver-high' }
  const family = { id: 'acme/solver', efforts: ['low', 'high'] }
  for (const [first, next] of [[model, family], [family, model]]) {
    const file = path.join(tmp(), 'placeholders.json')
    const load = models => groupsFor(models, new PlaceholderPool(file))
    const id = 'magpie-acme-solver-high'
    assert.equal(resolveVariant(id, load([first])).ref, first.id)
    assert.equal(resolveVariant(id, load([next])), undefined)
    const both = load([next, first])
    assert.equal(resolveVariant(id, both).ref, first.id)
    for (const f of both) for (const v of f.variants) {
      const choice = resolveVariant(v.id, both)
      assert.equal(choice.ref, f.ref)
      assert.equal(choice.effort, v.effort)
    }
  }
})

test('a legacy hashed id keeps its number even if the original clash is filtered out on upgrade', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const model = { id: 'acme/model_a', efforts: ['high'] }
  const id = 'magpie-acme-model-a-0ead62-high'
  const old = new PlaceholderPool(file).bind(['magpie-acme-model-a', id])
  const p = new PlaceholderPool(file)
  const groups = groupsFor([model], p)
  const { catalogue } = injectCatalogue({ models: {} }, groups, p)
  assert.equal(groups[0].variants[0].id, id)
  assert.equal(numberOf(catalogue.models[id]), old.get(id))
  assert.equal(groupsFor([model], new PlaceholderPool(file))[0].variants[0].id, id)
})

test('an ambiguous legacy id stays unavailable even after a restart with just one candidate', () => {
  for (const [id, models] of [
    ['magpie-p-a-b', [{ id: 'p/a_b' }, { id: 'p/a-b' }]],
    ['magpie-p-m-high', [{ id: 'p/m', efforts: ['high'] }, { id: 'p/m-high' }]],
  ]) {
    const file = path.join(tmp(), 'placeholders.json')
    const number = new PlaceholderPool(file).bind([id]).get(id)
    for (const selection of [models, [models[0]], [models[1]]]) {
      const p = new PlaceholderPool(file)
      const families = groupsFor(selection, p)
      const { catalogue, added } = injectCatalogue({ models: {} }, families, p)
      assert.equal(resolveVariant(id, families), undefined)
      assert.equal(added.length, selection.length)
      assert.deepEqual(added.map(key => resolveVariant(key, families).ref), selection.map(m => m.id))
      for (const key of added) assert.notEqual(numberOf(catalogue.models[key]), number)
    }
  }
})

test('a known legacy hash leaves one owner for the plain id', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const ids = ['magpie-acme-model-a', 'magpie-acme-model-a-0ead62']
  const old = new PlaceholderPool(file).bind(ids)
  const p = new PlaceholderPool(file)
  const models = [{ id: 'acme/model-a' }, { id: 'acme/model_a' }]
  const groups = groupsFor(models, p)
  const { catalogue, added } = injectCatalogue({ models: {} }, groups, p)
  assert.deepEqual(added, ids)
  for (const id of ids) assert.equal(numberOf(catalogue.models[id]), old.get(id))
})

test('a new level that overlaps an existing model preserves the other levels and their numbers', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const family = { id: 'p/m', efforts: ['low'] }
  const standalone = { id: 'p/m-high' }
  const load = models => {
    const p = new PlaceholderPool(file)
    const groups = groupsFor(models, p)
    return { groups, ...injectCatalogue({ models: {} }, groups, p) }
  }
  const initial = load([family, standalone])
  const expanded = { ...family, efforts: ['high', 'low', 'medium', 'ultra'] }
  for (const models of [[standalone, expanded], [expanded], [expanded, standalone]]) {
    const { groups, catalogue } = load(models)
    const solver = groups.find(f => f.ref === family.id)
    assert.equal(solver.group, 'magpie-p-m')
    assert.deepEqual(solver.efforts, ['low', 'medium'])
    assert.equal(catalogue.models['magpie-p-m-low'].model, initial.catalogue.models['magpie-p-m-low'].model)
    assert.equal(resolveVariant('magpie-p-m-high', groups)?.ref, models.includes(standalone) ? standalone.id : undefined)
  }
})

test('a real model can already have the id formed by adding the hash suffix', () => {
  const models = ['acme/model-a', 'acme/model_a', 'acme/model-a-0ead62'].map(id => ({ id }))
  const groups = groupsFor(models)
  assert.equal(new Set(groups.map(f => f.group)).size, models.length)
  for (const f of groups) assert.equal(resolveVariant(f.group, groups).ref, f.ref)
})

test('the picker omits effort aliases that the Gemini gateway silently converts', () => {
  const p = pool()
  const families = groupsFor([
    { id: 'test/full', efforts: ['none', 'minimal', 'low', 'high', 'max', 'ultra', 'persistent'] },
    { id: 'test/default', efforts: ['none'] },
  ], p)
  const { catalogue, added } = injectCatalogue(googleCatalogue(), families, p)
  const levels = ['low', 'high', 'max', 'persistent']
  assert.deepEqual(added, [...levels.map(e => 'magpie-test-full-' + e), 'magpie-test-default'])
  assert.deepEqual(catalogue.groupedModels['magpie-test-full'].supportedThinkingLevels.map(l => l.thinkingSuffix), levels)
  assert.equal(resolveVariant('magpie-test-full-persistent', families).effort, 'persistent')
  assert.equal(resolveVariant('magpie-test-default', families).effort, '')
  for (const alias of ['none', 'minimal', 'ultra']) {
    const old = 'magpie-test-full-' + alias
    assert.equal(resolveVariant(old, families), undefined)
    assert.equal(roleIds(families).includes(old), false)
    assert.equal(resolveVariant(old, groupsFor([{ id: 'test/full-' + alias }], p)), undefined)
  }
})

test('resolveVariant maps an entry back to the magpie model and level', () => {
  const families = groupsFor(MODELS)
  const sol = resolveVariant('magpie-acme-gpt-6.2-sol-high', families)
  assert.deepEqual({ ref: sol.ref, effort: sol.effort }, { ref: 'acme/gpt-6.2-sol', effort: 'high' })
  assert.equal(resolveVariant('magpie-deepseek-deepseek-v4-pro', families).effort, '')
  assert.equal(resolveVariant('gemini-4-neon-high', families), undefined)
  assert.equal(resolveVariant('magpie-unknown', families), undefined)
})

test("injectCatalogue adds magpie entries after Google's and leaves Google's as they were", () => {
  const google = googleCatalogue()
  const before = structuredClone(google)
  const { catalogue, added } = injectCatalogue(google, groupsFor(MODELS), pool())
  assert.deepEqual(google, before, 'the catalogue passed in is not changed')
  for (const [id, entry] of Object.entries(before.models)) assert.deepEqual(catalogue.models[id], entry)
  assert.deepEqual(catalogue.groupedModels['gemini-4-neon'], before.groupedModels['gemini-4-neon'])
  assert.equal(catalogue.defaultAgentModelId, 'gemini-4-neon-high')
  assert.equal(added.length, 4)
  const entry = catalogue.models['magpie-acme-gpt-6.2-sol-high']
  assert.equal(entry.apiProvider, DEFAULT_API_PROVIDER)
  assert.ok(!CAPPED_API_PROVIDERS.has(entry.apiProvider), 'the default provider is not one the 256K cap applies to')
  assert.equal(entry.maxTokens, 922000)
  assert.equal(entry.maxOutputTokens, 128000)
  assert.equal(entry.supportsImages, true)
  assert.equal(entry.supportsThinking, true)
  assert.equal(entry.tagTitle, 'magpie')
  assert.equal(catalogue.models['magpie-deepseek-deepseek-v4-pro'].supportsThinking, false)
  const family = catalogue.groupedModels['magpie-acme-gpt-6.2-sol']
  assert.deepEqual(family.supportedThinkingLevels.map(l => l.thinkingSuffix), ['low', 'high', 'xhigh'])
  assert.equal(family.defaultThinkingSuffix, 'high')
  // into the first group of "Recommended" only, after Google's
  assert.deepEqual(catalogue.agentModelSorts[0], before.agentModelSorts[0])
  assert.deepEqual(catalogue.agentModelSorts[1].groups[0].modelIds, ['gemini-4-neon-low', 'gemini-4-neon-high', ...added])
  assert.deepEqual(catalogue.agentModelSorts[1].groups[1], { modelIds: ['x'] })
})

// The declared output is also each turn's output limit, and the language server compacts
// at maxTokens − max(maxOutputTokens, 40000). A model whose output equals its window
// (grok-4.7, 500K/500K) declares half of it, leaving the other half to the conversation.
// A fixed 64K cap was proposed for this repo and declined (2026-11-30).
test('an entry declares the model’s own output, at most half its window', () => {
  const families = groupsFor([
    { id: 'acme/grok-4.7', name: 'Grok 4.7', context: 500000, output: 500000, efforts: [] },
    { id: 'acme/short', name: 'Short', context: 400000, output: 32000, efforts: [] },
  ])
  const { catalogue } = injectCatalogue({ models: {} }, families, pool())
  assert.equal(catalogue.models['magpie-acme-grok-4.7'].maxOutputTokens, 250000)
  assert.equal(catalogue.models['magpie-acme-short'].maxOutputTokens, 32000)
})

test("magpie's entries take placeholder enums Google doesn't use, one each", () => {
  const { catalogue } = injectCatalogue(googleCatalogue(), groupsFor(MODELS), pool())
  const numbers = Object.values(catalogue.models).filter(e => e.tagTitle === 'magpie').map(numberOf)
  assert.ok(numbers.every(n => n >= BAND.from && n <= BAND.to && n !== 1200))
  assert.equal(new Set(numbers).size, numbers.length)
})

test('an entry keeps its placeholder across restarts, and moves only off one Google starts using', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const first = injectCatalogue(googleCatalogue(), groupsFor(MODELS), new PlaceholderPool(file)).catalogue
  const again = injectCatalogue(googleCatalogue(), groupsFor([...MODELS].reverse()), new PlaceholderPool(file)).catalogue
  for (const id of Object.keys(first.models).filter(id => id.startsWith('magpie-'))) assert.equal(again.models[id].model, first.models[id].model)
  const taken = first.models['magpie-deepseek-deepseek-v4-pro'].model
  const later = googleCatalogue()
  later.models['gemini-new'] = { model: taken }
  const moved = injectCatalogue(later, groupsFor(MODELS), new PlaceholderPool(file)).catalogue
  assert.notEqual(moved.models['magpie-deepseek-deepseek-v4-pro'].model, taken)
  assert.equal(moved.models['gemini-new'].model, taken)
  assert.equal(moved.models['magpie-acme-gpt-6.2-sol-low'].model, first.models['magpie-acme-gpt-6.2-sol-low'].model)
})

test('PlaceholderPool keeps the number of an id not shown now, for when it comes back', () => {
  const file = path.join(tmp(), 'placeholders.json')
  const first = new PlaceholderPool(file).bind(['magpie-acme-gpt-6.2-sol-xhigh', 'magpie-gone'])
  // a new id, so the file is written again while magpie-gone isn't shown
  new PlaceholderPool(file).bind(['magpie-acme-gpt-6.2-sol-xhigh', 'magpie-other'])
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.v, 1)
  assert.equal(saved.bindings['magpie-gone'].n, first.get('magpie-gone'), 'kept while it is away')
  const back = new PlaceholderPool(file).bind(['magpie-acme-gpt-6.2-sol-xhigh', 'magpie-gone', 'magpie-new'])
  assert.equal(back.get('magpie-gone'), first.get('magpie-gone'), 'and its own again when it comes back')
  assert.equal(back.get('magpie-acme-gpt-6.2-sol-xhigh'), first.get('magpie-acme-gpt-6.2-sol-xhigh'), 'a saved Orchestrator setting still names the same entry')
  assert.ok(![first.get('magpie-gone'), first.get('magpie-acme-gpt-6.2-sol-xhigh')].includes(back.get('magpie-new')))
})

test('PlaceholderPool starts each new id at a number of its own, and reuses the stalest when full', () => {
  const a = new PlaceholderPool(undefined).bind(['magpie-a', 'magpie-b', 'magpie-c'])
  assert.equal(new Set(a.values()).size, 3)
  assert.equal(new PlaceholderPool(undefined).bind(['magpie-b']).get('magpie-b'), a.get('magpie-b'), 'not the next free one after the others')
  const full = new PlaceholderPool(undefined)
  full.bind(Array.from({ length: BAND.to - BAND.from + 1 }, (_, i) => `magpie-${i}`))
  full.bindings['magpie-0'].seen = '2000-01-01'
  const reused = full.bind(['magpie-extra']).get('magpie-extra')
  assert.ok(Number.isInteger(reused))
  assert.equal('magpie-0' in full.bindings, false, 'the binding seen longest ago made way')
})

test('injectCatalogue skips what has no placeholder left', () => {
  const models = Array.from({ length: BAND.to - BAND.from + 1 }, (_, i) => ({ id: `p/m${String(i).padStart(3, '0')}`, name: `M${i}`, context: 100000 }))
  const { added, skipped } = injectCatalogue(googleCatalogue(), groupsFor(models), pool(), { maxEntries: 5000 })
  assert.equal(added.length, BAND.to - BAND.from, 'all but the one number Google holds in the band')
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].why, 'placeholders')
})

test('the catalogue and roles agree when there are only enough placeholders for some levels', () => {
  const partial = { bind: ids => new Map([[ids[1], BAND.from]]) }
  const { catalogue, offered, added } = injectCatalogue(googleCatalogue(), groupsFor(MODELS), partial)
  assert.deepEqual(added, ['magpie-acme-gpt-6.2-sol-high'])
  assert.deepEqual(offered.map(f => f.efforts), [['high']])
  assert.deepEqual(roleIds(offered), ['magpie-acme-gpt-6.2-sol', ...added])
  assert.equal(catalogue.groupedModels[offered[0].group].defaultThinkingSuffix, 'high')
})

test('injectCatalogue stops at maxEntries, whole models at a time', () => {
  const { added, skipped } = injectCatalogue(googleCatalogue(), groupsFor(MODELS), pool(), { maxEntries: 2 })
  assert.deepEqual(added, ['magpie-deepseek-deepseek-v4-pro'])
  assert.deepEqual(skipped, [{ ref: 'acme/gpt-6.2-sol', why: 'maxEntries' }])
})

test('injectCatalogue never shadows an id Google uses', () => {
  const google = googleCatalogue()
  google.models['magpie-deepseek-deepseek-v4-pro'] = { displayName: 'Google’s own', model: 'MODEL_PLACEHOLDER_M50' }
  const { catalogue, skipped } = injectCatalogue(google, groupsFor(MODELS), pool())
  assert.equal(catalogue.models['magpie-deepseek-deepseek-v4-pro'].displayName, 'Google’s own')
  assert.deepEqual(skipped, [{ ref: 'deepseek/deepseek-v4-pro', why: 'clash' }])
})

test('injectCatalogue: no magpie models, or a catalogue without sorts', () => {
  const google = googleCatalogue()
  assert.equal(injectCatalogue(google, [], pool()).catalogue, google)
  const { catalogue, added } = injectCatalogue({ models: {} }, groupsFor(MODELS), pool())
  assert.equal(added.length, 4)
  assert.equal(catalogue.agentModelSorts, undefined, 'no sort is made up: the picker then lists every model')
})

const experiments = () => ({
  experimentIds: [1, 2],
  flags: [
    { name: 'enable-orchestrator-model-selection', boolValue: true },
    { name: 'orchestrator-model-roles', stringValue: JSON.stringify({ orchestrators: ['gemini-4-neon', 'claude-opus-5-5'], executors: ['gemini-4-hydrogen'] }) },
  ],
})

// The Orchestrator filter in Antigravity's UI (renderer main.js, 2.36.0).
const offered = (ids, roles) => ids.filter(id => new Set(roles).has(id.replace(/-(low|medium|high|xhigh|max)$/, '')))

test("injectRoles offers magpie's entries in both Orchestrator roles, after Google's", () => {
  const families = groupsFor([MODELS[0], MODELS[1], { id: 'x/y', efforts: ['persistent', 'high'] }, { id: 'x/model-max' }])
  const before = experiments()
  const { response, found, added } = injectRoles(before, families)
  assert.equal(found, true)
  assert.equal(added, roleIds(families).length)
  const roles = JSON.parse(response.flags[1].stringValue)
  assert.deepEqual(roles.orchestrators.slice(0, 2), ['gemini-4-neon', 'claude-opus-5-5'], "Google's own stay first")
  assert.equal(roles.executors[0], 'gemini-4-hydrogen')
  const ids = families.flatMap(f => f.variants.map(v => v.id))
  assert.deepEqual(offered(ids, roles.orchestrators), ids, 'persistent and models named like an effort pass the UI filter')
  assert.deepEqual(offered(ids, roles.executors), ids)
  assert.deepEqual(response.flags[0], before.flags[0])
  assert.equal(JSON.parse(before.flags[1].stringValue).orchestrators.length, 2, 'the response passed in is not changed')
  assert.deepEqual(JSON.parse(injectRoles(response, families).response.flags[1].stringValue), roles, 'twice: no duplicates')
})

test('injectRoles: executors only, off, and a response without the flag', () => {
  const families = groupsFor(MODELS)
  const executorsOnly = JSON.parse(injectRoles(experiments(), families, 'executors').response.flags[1].stringValue)
  assert.deepEqual(executorsOnly.orchestrators, ['gemini-4-neon', 'claude-opus-5-5'])
  assert.ok(executorsOnly.executors.includes('magpie-acme-gpt-6.2-sol'))
  const off = experiments()
  assert.equal(injectRoles(off, families, 'off').response, off)
  const none = { flags: [{ name: 'other', boolValue: true }] }
  assert.deepEqual(injectRoles(none, families), { response: none, found: false, added: 0 })
  const broken = { flags: [{ name: 'orchestrator-model-roles', stringValue: 'not json' }] }
  assert.equal(injectRoles(broken, families).response, broken)
})

test('keepMendelOnCloudCode keeps flag polls on Cloud Code and touches nothing else', () => {
  const response = { flags: [
    { name: 'use-aicode-mendel', boolValue: true },
    { name: 'shadow-call-aicode-mendel', boolValue: true },
    { name: 'orchestrator-model-roles', stringValue: '{}' },
  ] }
  const { response: out, changed } = keepMendelOnCloudCode(response)
  assert.equal(changed, true)
  assert.deepEqual(out.flags[0], { name: 'use-aicode-mendel', boolValue: false })
  assert.deepEqual(out.flags.slice(1), response.flags.slice(1))
  assert.equal(response.flags[0].boolValue, true, 'the response passed in is not changed')
  assert.equal(keepMendelOnCloudCode(out).changed, false)
  assert.equal(keepMendelOnCloudCode({ flags: [] }).changed, false)
  assert.equal(keepMendelOnCloudCode(undefined).changed, false)
})
