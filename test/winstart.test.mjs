// Starting the endpoint outside magpie's job on Windows, through WMI. The real start
// runs on Windows only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { utilityEnv } from '../lib/child-env.mjs'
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

test('only selected Windows daemon variables cross the launch pipe, never command arguments', async () => {
  const source = {
    SystemRoot: 'C:\\Windows', PATH: 'C:\\bin', AGY_NATIVE_STATE: 'C:\\a b\\ü.json', AGY_NATIVE_DATA: 'C:\\state',
    HTTPS_PROXY: 'http://example:TEST-ONLY@proxy.invalid', https_proxy: 'http://other.invalid', no_proxy: 'direct.invalid',
    SECRET: 'unrelated', AGY_NATIVE_START_LINE: 'unrelated', NODE_OPTIONS: 'unrelated',
  }
  let received
  const run = (file, args, options, done) => {
    assert.match(file, /powershell\.exe$/)
    assert.deepEqual(options.env, { SystemRoot: source.SystemRoot, PATH: source.PATH })
    assert.doesNotMatch(args.join(' '), /Get-ChildItem|GetEnvironmentVariables|TEST-ONLY|daemon\.mjs|unrelated/)
    return { stdin: new Writable({ write(data, _encoding, callback) {
      received = JSON.parse(data.toString())
      done(null, 'pid 1900\r\n')
      callback()
    } }) }
  }
  const env = new Proxy(source, { ownKeys() { throw new Error('the environment must not be enumerated') } })
  const pid = await startOutsideJob('C:\\bun.exe', ['C:\\a b\\daemon.mjs'], { env, cwd: 'C:\\state', run })
  assert.equal(pid, 1900)
  assert.equal(received.dir, 'C:\\state')
  assert.equal(received.line, 'C:\\bun.exe "C:\\a b\\daemon.mjs"')
  assert.deepEqual(received.variables.sort(), [
    'SystemRoot=C:\\Windows', 'PATH=C:\\bin', 'AGY_NATIVE_STATE=C:\\a b\\ü.json', 'AGY_NATIVE_DATA=C:\\state',
    'AGY_NATIVE_GOOGLE_PROXY=' + source.HTTPS_PROXY, 'NO_PROXY=direct.invalid',
  ].sort())
})

test('a failed WMI launch cannot echo configuration through stdout or the subprocess error', async () => {
  const run = (_file, _args, _options, done) => ({ stdin: new Writable({ write(_data, _encoding, callback) {
    done(new Error('TEST-ONLY'), 'error TEST-ONLY')
    callback()
  } }) })
  await assert.rejects(startOutsideJob('C:\\bun.exe', [], { env: {}, run }), { message: 'no process id from Win32_Process.Create' })
})

test('the process gets its command line, folder and selected environment, and its pid comes back', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60000 }, async t => {
  const dir = tempDir('agy native start ')
  const out = path.join(dir, 'out.json')
  const script = path.join(dir, 'report it.mjs')
  fs.writeFileSync(script, `import fs from 'node:fs'
fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, args: process.argv.slice(3), cwd: process.cwd(), mark: process.env.AGY_NATIVE_TEST_MARK ?? null, dir: process.env.AGY_NATIVE_DATA }))
`)
  const pid = await startOutsideJob(process.execPath, [script, out, 'two words', 'a "quote"', 'ends\\'], {
    env: { ...utilityEnv(), AGY_NATIVE_DATA: 'ü 1', AGY_NATIVE_TEST_MARK: 'unrelated' }, cwd: dir,
  })
  const end = Date.now() + 20000
  while (!fs.existsSync(out) && Date.now() < end) await new Promise(r => setTimeout(r, 100))
  const seen = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.equal(seen.pid, pid)
  assert.deepEqual(seen.args, ['two words', 'a "quote"', 'ends\\'])
  assert.equal(seen.cwd.toLowerCase(), dir.toLowerCase())
  assert.equal(seen.dir, 'ü 1', 'the allowed value is passed intact')
  assert.equal(seen.mark, null, 'unrelated values are omitted')
})

test('a start that fails says why', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60000 }, async () => {
  await assert.rejects(startOutsideJob(process.execPath, ['-e', '0'], { env: utilityEnv(), cwd: 'Z:\\no\\such\\folder' }), /Win32_Process\.Create returned \d+|no process id/)
})
