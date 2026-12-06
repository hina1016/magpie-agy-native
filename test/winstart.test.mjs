// Starting the endpoint outside magpie's job on Windows, through WMI. The real start
// runs on Windows only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { quoteArg, startOutsideJob } from '../lib/winstart.mjs'
import { tempDir } from './tempdir.mjs'

test('arguments are quoted as the C runtime reads them back', () => {
  assert.equal(quoteArg('C:\\bun\\bun.exe'), 'C:\\bun\\bun.exe')
  assert.equal(quoteArg('C:\\Program Files\\bun.exe'), '"C:\\Program Files\\bun.exe"')
  assert.equal(quoteArg(''), '""')
  assert.equal(quoteArg('say "hi"'), '"say \\"hi\\""')
  assert.equal(quoteArg('C:\\a dir\\'), '"C:\\a dir\\\\"')
  assert.equal(quoteArg('a\\"b c'), '"a\\\\\\"b c"')
})

test('the process gets its command line, folder and environment, and its pid comes back', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60000 }, async t => {
  const dir = tempDir('agy native start ')
  const out = path.join(dir, 'out.json')
  const script = path.join(dir, 'report it.mjs')
  fs.writeFileSync(script, `import fs from 'node:fs'
fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, args: process.argv.slice(3), cwd: process.cwd(), mark: process.env.AGY_NATIVE_TEST_MARK, line: process.env.AGY_NATIVE_START_LINE ?? null }))
`)
  const pid = await startOutsideJob(process.execPath, [script, out, 'two words', 'a "quote"', 'ends\\'], {
    env: { ...process.env, AGY_NATIVE_TEST_MARK: 'ü 1' }, cwd: dir,
  })
  const end = Date.now() + 20000
  while (!fs.existsSync(out) && Date.now() < end) await new Promise(r => setTimeout(r, 100))
  const seen = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.equal(seen.pid, pid)
  assert.deepEqual(seen.args, ['two words', 'a "quote"', 'ends\\'])
  assert.equal(seen.cwd.toLowerCase(), dir.toLowerCase())
  assert.equal(seen.mark, 'ü 1', 'the whole environment is handed on')
  assert.equal(seen.line, null, 'the start line itself is not')
})

test('a start that fails says why', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60000 }, async () => {
  await assert.rejects(startOutsideJob(process.execPath, ['-e', '0'], { cwd: 'Z:\\no\\such\\folder' }), /Win32_Process\.Create returned \d+|no process id/)
})
