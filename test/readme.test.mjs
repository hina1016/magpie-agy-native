// The READMEs against the code: the options and their defaults, and the files the plugin
// keeps. README.md and README.en.md say the same, section for section.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { optionsOf, DEFAULT_PORT, DEFAULT_UPSTREAM } from '../lib/paths.mjs'
import { DEFAULT_API_PROVIDER, DEFAULT_MAX_ENTRIES } from '../lib/catalog.mjs'

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const READMES = ['README.md', 'README.en.md']

test('both READMEs put credential and profile access notices before the first section', () => {
  for (const file of READMES) {
    const intro = read(file).split(/^## /m)[0]
    const notice = intro.split('> [!IMPORTANT]')[1]?.split(/\n\n/)[0]
    for (const term of ['Google', 'Windows', 'shell=all', 'shell=off', 'backupProfiles', file === 'README.md' ? '读取凭据' : 'Reads credentials']) {
      assert.ok(notice?.includes(term), file + ' notice is missing ' + term)
    }
  }
})

const DEFAULTS = {
  port: String(DEFAULT_PORT),
  shell: optionsOf({}).shell,
  backupProfiles: String(optionsOf({}).backupProfiles),
  maxEntries: String(DEFAULT_MAX_ENTRIES),
  orchestrator: optionsOf({}).orchestrator,
  teamwork: optionsOf({}).teamwork,
  upstream: DEFAULT_UPSTREAM,
  proxy: '',
  apiProvider: DEFAULT_API_PROVIDER,
}

// The options table, as option → default ("empty" and "空" are '').
function optionsTable(text) {
  const section = text.split(/^### (?:Options|选项)$/m)[1].split(/^#/m)[0]
  const rows = {}
  for (const line of section.split('\n')) {
    const cells = line.split('|').map(cell => cell.trim())
    const name = /^`(\w+)`$/.exec(cells[1] ?? '')?.[1]
    if (name) rows[name] = cells[2].replace(/^`|`$/g, '').replace(/^(empty|空)$/, '')
  }
  return rows
}

test('each README lists every option with the default the code gives it', () => {
  assert.deepEqual(Object.keys(DEFAULTS).sort(), Object.keys(optionsOf({})).sort())
  for (const file of READMES) assert.deepEqual(optionsTable(read(file)), DEFAULTS, file)
})

test("package.json offers magpie the options with the code's defaults", () => {
  const { options } = JSON.parse(read('package.json')).magpie
  assert.deepEqual(Object.keys(options).sort(), Object.keys(DEFAULTS).sort())
  for (const [name, value] of Object.entries(options)) assert.equal(String(value), DEFAULTS[name], name)
})

test('the files a README names are the ones the plugin keeps', () => {
  const code = ['daemon.mjs', 'lib/paths.mjs', 'lib/proxy.mjs', 'lib/supervisor.mjs', 'lib/shell.mjs'].map(read).join('\n')
  for (const file of READMES) {
    const named = [...read(file).matchAll(/~\/\.config\/magpie\/agy-native\/([\w.-]+)/g)].map(m => m[1])
    assert.ok(named.length >= 4, file)
    for (const name of new Set(named)) assert.ok(code.includes(`'${name}'`), `${file} names ${name}, which no code writes`)
  }
})

test('README.md and README.en.md have the same sections and tables', () => {
  const shape = text => text.split('\n').filter(line => /^#|^\| `/.test(line)).map(line => line.startsWith('#') ? line.split(' ')[0] : '|')
  assert.deepEqual(shape(read('README.md')), shape(read('README.en.md')))
})
