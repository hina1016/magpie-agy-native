// Conventions the code keeps, checked over its source.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const filesIn = (dir, pattern) => fs.readdirSync(path.join(root, dir)).filter(f => pattern.test(f)).map(f => `${dir}/${f}`)
const source = file => fs.readFileSync(path.join(root, file), 'utf8')
// The code alone, without its comments (a URL's "//" follows a colon, so it stays).
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')

const RUNTIME = () => [...filesIn('lib', /\.mjs$/), 'daemon.mjs', 'index.mjs', 'agent.js']
const TESTS = () => [...filesIn('test', /\.mjs$/), ...filesIn('test/platform', /\.mjs$/)]
const SCRIPTS = () => filesIn('scripts', /\.mjs$/)

// Node's fetch adds Sec-Fetch-Mode, which the endpoint refuses as a browser's mark
// (callerRefusal in lib/proxy.mjs). Only the requests that leave the computer use it.
const FETCH_ALLOWED = new Set(['lib/upstream.mjs', 'lib/google-transport.mjs', 'scripts/build-native.mjs'])

test('only requests to Google, magpie and downloads use fetch; the endpoint is asked over node:http', () => {
  const using = [...RUNTIME(), ...TESTS(), ...SCRIPTS()].filter(f => /\bfetch\s*\(/.test(code(source(f))))
  assert.deepEqual(using.filter(f => !FETCH_ALLOWED.has(f)), [],
    'ask the endpoint over node:http: askLocal() in lib/local.mjs, request() in test/request.mjs')
})

test('tests make temp folders through test/tempdir.mjs, which takes them out', () => {
  const making = TESTS().filter(f => f !== 'test/tempdir.mjs' && /\bmkdtemp(Sync)?\s*\(/.test(code(source(f))))
  assert.deepEqual(making, [], 'use tempDir(prefix) from test/tempdir.mjs')
})

test('every module begins with a comment saying what it is for', () => {
  const files = [...RUNTIME(), ...SCRIPTS(), ...filesIn('test/platform', /\.mjs$/), 'native-src/main.go']
  assert.deepEqual(files.filter(f => !/^\/\/ \S/.test(source(f))), [])
})
