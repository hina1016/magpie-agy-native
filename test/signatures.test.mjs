import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SignatureVault, PLACEHOLDER_SIGNATURE, canonicalJSON, isStandIn } from '../lib/signatures.mjs'
import { tempDir } from './tempdir.mjs'

const vaultFile = () => path.join(tempDir('agy-native-sig-'), 'signature-vault.json')
const DAY = 24 * 60 * 60 * 1000

test('canonicalJSON ignores key order and keeps array order', () => {
  assert.equal(canonicalJSON({ b: 1, a: { d: [2, 1], c: null } }), canonicalJSON({ a: { c: null, d: [2, 1] }, b: 1 }))
  assert.notEqual(canonicalJSON([1, 2]), canonicalJSON([2, 1]))
  assert.equal(canonicalJSON(undefined), 'null')
})

test('SignatureVault hides magpie signatures on tool calls and puts them back', () => {
  const file = vaultFile()
  const parts = [
    { functionCall: { id: 'call_1', name: 'view_file', args: { path: 'a', lines: [1, 2] } }, thoughtSignature: 'magpie-sig-1' },
    { functionCall: { name: 'list_dir', args: {} } },
    { text: 'thinking', thought: true, thoughtSignature: 'text-sig' },
  ]
  assert.equal(new SignatureVault(file).hide(parts), 1)
  assert.equal(parts[0].thoughtSignature, PLACEHOLDER_SIGNATURE)
  assert.equal(parts[1].thoughtSignature, PLACEHOLDER_SIGNATURE, 'a call without one gets the stand-in too, which Google accepts')
  assert.equal(parts[2].thoughtSignature, 'text-sig', 'only tool calls are touched')
  // the language server sends the history back; a fresh vault reads the saved file
  const history = [{ role: 'model', parts: [
    { functionCall: { id: 'call_1', name: 'view_file', args: { path: 'a', lines: [1, 2] } }, thoughtSignature: PLACEHOLDER_SIGNATURE },
    { functionCall: { name: 'list_dir', args: {} }, thoughtSignature: PLACEHOLDER_SIGNATURE },
    { functionCall: { name: 'grep', args: {} }, thoughtSignature: 'other-sig' },
  ] }]
  assert.deepEqual(new SignatureVault(file).restore(history), { restored: 1, dropped: 1 })
  assert.equal(history[0].parts[0].thoughtSignature, 'magpie-sig-1')
  assert.equal('thoughtSignature' in history[0].parts[1], false, 'a stand-in with nothing behind it is dropped, not sent to magpie')
  assert.equal(history[0].parts[2].thoughtSignature, 'other-sig', 'a signature that is not the stand-in is left alone')
})

test('SignatureVault finds a call by name and arguments when its id is gone, in any key order', () => {
  const vault = new SignatureVault(undefined)
  vault.hide([{ functionCall: { id: 'call_9', name: 'grep', args: { query: 'x', path: '.' } }, thoughtSignature: 'sig-9' }])
  const history = [{ parts: [{ functionCall: { name: 'grep', args: { path: '.', query: 'x' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] }]
  assert.deepEqual(vault.restore(history), { restored: 1, dropped: 0 })
  assert.equal(history[0].parts[0].thoughtSignature, 'sig-9')
})

test('SignatureVault keeps the latest signatures up to its limit', () => {
  const file = vaultFile()
  const vault = new SignatureVault(file, { limit: 4 })
  for (let i = 0; i < 5; i++) vault.hide([{ functionCall: { id: `c${i}`, name: 'n', args: { i } }, thoughtSignature: `s${i}` }])
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.v, 1)
  // a call is kept under two fingerprints, its id and its name with arguments
  assert.deepEqual(saved.entries.map(e => e[1]), ['s3', 's3', 's4', 's4'])
})

test('SignatureVault forgets signatures older than keepDays, and ignores a file it does not know', () => {
  const file = vaultFile()
  fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [['id old', 'old-sig', Date.now() - 40 * DAY], ['id recent', 'recent-sig', Date.now() - DAY]] }))
  new SignatureVault(file, { keepDays: 30 }).hide([{ functionCall: { id: 'new', name: 'n', args: {} }, thoughtSignature: 'new-sig' }])
  const sigs = JSON.parse(fs.readFileSync(file, 'utf8')).entries.map(e => e[1])
  assert.ok(!sigs.includes('old-sig'))
  assert.ok(sigs.includes('recent-sig') && sigs.includes('new-sig'))
  fs.writeFileSync(file, JSON.stringify({ call_1: 'x' }))
  assert.equal(new SignatureVault(file).entries.size, 0)
})

// What the language server hands back for the stand-in: the same bytes, in standard
// base64 (captured with agy on 2026-11-29).
const RE_ENCODED = 'skip/thought/signature/validator'
const call = (id, name = 'read_file', args = { Path: `/w/${id}` }) => ({ id, name, args })

test('the stand-in is found in either spelling of base64, and nothing else is', () => {
  assert.equal(Buffer.from(PLACEHOLDER_SIGNATURE, 'base64url').toString('base64'), RE_ENCODED, 'what the language server does to it')
  for (const s of [PLACEHOLDER_SIGNATURE, RE_ENCODED, `${RE_ENCODED}==`]) assert.equal(isStandIn(s), true, s)
  for (const s of ['skip_thought_signature', 'REAL-SIG', '', undefined, 42]) assert.equal(isStandIn(s), false, String(s))
})

test('a call handed back with the re-encoded stand-in gets its own signature again', () => {
  const vault = new SignatureVault(undefined)
  const reply = [{ functionCall: call('c1'), thoughtSignature: 'REAL-1' }, { functionCall: call('c2') }]
  vault.hide(reply)
  assert.ok(reply.every(p => p.thoughtSignature === PLACEHOLDER_SIGNATURE))
  const history = [{ role: 'model', parts: [{ functionCall: call('c1'), thoughtSignature: RE_ENCODED }, { functionCall: call('c2'), thoughtSignature: RE_ENCODED }] }]
  assert.deepEqual(vault.restore(history), { restored: 1, dropped: 1 })
  assert.equal(history[0].parts[0].thoughtSignature, 'REAL-1')
  assert.equal('thoughtSignature' in history[0].parts[1], false, 'nothing behind it: dropped, never sent to magpie')
  // a reply that carries the re-encoded stand-in itself is not kept as a signature
  vault.hide([{ functionCall: call('c3'), thoughtSignature: RE_ENCODED }])
  const again = [{ parts: [{ functionCall: call('c3'), thoughtSignature: PLACEHOLDER_SIGNATURE }] }]
  vault.restore(again)
  assert.equal('thoughtSignature' in again[0].parts[0], false)
})

const scope = { sessionId: 'session-one', model: 'provider/model-one' }
const listing = (id, thoughtSignature) => ({ functionCall: call(id, 'list_dir', { path: '.' }), thoughtSignature })

function restoredListing(vault, id, where = scope) {
  const part = listing(id, RE_ENCODED)
  vault.restore([{ parts: [part] }], where)
  return part.thoughtSignature
}

test('the same tool call is isolated by session and model, including after a restart', () => {
  const file = vaultFile()
  const vault = new SignatureVault(file)
  const otherSession = { ...scope, sessionId: 'session-two' }
  const otherModel = { ...scope, model: 'provider/model-two' }
  vault.hide([listing('same-id', 'first')], scope)
  vault.hide([listing('same-id', 'second')], otherSession)
  vault.hide([listing('same-id', 'third')], otherModel)
  const next = new SignatureVault(file)
  for (const id of ['same-id', undefined]) {
    assert.equal(restoredListing(next, id), 'first')
    assert.equal(restoredListing(next, id, otherSession), 'second')
    assert.equal(restoredListing(next, id, otherModel), 'third')
    assert.equal(restoredListing(next, id, { ...otherSession, model: otherModel.model }), undefined)
  }
  const saved = fs.readFileSync(file, 'utf8')
  for (const field of ['same-id', scope.sessionId, scope.model, 'list_dir', 'path']) assert.ok(!saved.includes(field))
})

test('an ID must match the tool and arguments, and a different ID never falls back', () => {
  const vault = new SignatureVault(undefined)
  vault.hide([listing('one', 'first')], scope)
  assert.equal(restoredListing(vault, undefined), 'first')
  for (const id of ['two', ' ', 42]) assert.equal(restoredListing(vault, id), undefined)
  for (const functionCall of [call('one', 'list_dir', { path: '..' }), call('one', 'other', { path: '.' })]) {
    const part = { functionCall, thoughtSignature: PLACEHOLDER_SIGNATURE }
    assert.deepEqual(vault.restore([{ parts: [part] }], scope), { restored: 0, dropped: 1 })
  }
  vault.hide([listing('two', 'second')], scope)
  assert.equal(restoredListing(vault, 'one'), 'first')
  assert.equal(restoredListing(vault, 'two'), 'second')
  assert.equal(restoredListing(vault, undefined), undefined, 'neither signature can be identified without the ID')
})

test('a call without its own signature cannot inherit another one, in either order', () => {
  for (const unsigned of [undefined, RE_ENCODED]) {
    for (const firstSigned of [true, false]) {
      const file = vaultFile()
      const vault = new SignatureVault(file)
      const parts = [listing('one', 'first'), listing('two', unsigned)]
      if (!firstSigned) parts.reverse()
      for (const part of parts) vault.hide([part], scope)
      const next = new SignatureVault(file)
      assert.equal(restoredListing(next, 'one'), 'first')
      assert.equal(restoredListing(next, 'two'), undefined)
      assert.equal(restoredListing(next, undefined), undefined)
    }
  }
})

test('a reused ID or a repeated anonymous call with conflicting signatures is ambiguous', () => {
  for (const id of ['reused', undefined]) {
    for (const later of [undefined, 'second']) {
      const vault = new SignatureVault(undefined)
      vault.hide([listing(id, 'first')], scope)
      vault.hide([listing(id, later)], scope)
      assert.equal(restoredListing(vault, id), undefined)
      assert.equal(restoredListing(vault, undefined), undefined)
    }
  }
})

test('an incomplete scope and signatures from the old global vault are never reused', () => {
  const file = vaultFile()
  fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [['id one', 'legacy', Date.now()]] }))
  const vault = new SignatureVault(file)
  assert.equal(restoredListing(vault, 'one'), undefined)
  for (const where of [{ model: scope.model }, { sessionId: scope.sessionId }, { ...scope, sessionId: '' }]) {
    const part = listing('one', 'unknown')
    assert.equal(vault.hide([part], where), 0)
    assert.equal(part.thoughtSignature, PLACEHOLDER_SIGNATURE)
    assert.equal(restoredListing(vault, 'one', where), undefined)
  }
})

test('the vault expires signatures on load and while serving histories without new calls', () => {
  const file = vaultFile()
  const vault = new SignatureVault(file)
  vault.hide([listing('one', 'expired-in-memory')], scope)
  for (const entry of vault.entries.values()) entry.at -= 31 * DAY
  assert.equal(restoredListing(vault, 'one'), undefined)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, [])
  vault.hide([listing('one', 'expired-on-disk')], scope)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const entry of saved.entries) entry[2] -= 31 * DAY
  fs.writeFileSync(file, JSON.stringify(saved))
  const next = new SignatureVault(file)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, [])
  assert.equal(restoredListing(next, undefined), undefined)
})
