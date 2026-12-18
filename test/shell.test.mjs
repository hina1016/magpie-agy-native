import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { blockFor, withBlock, withoutBlock, applyBlock, profilesFor, loginShellOf, BEGIN, END } from '../lib/shell.mjs'
import { createProxy } from '../lib/proxy.mjs'
import { tempDir } from './tempdir.mjs'

const tmp = () => tempDir('agy-native-shell-')
const run = promisify(execFile)

test('the block sets CLOUD_CODE_URL only when the endpoint answers as itself', () => {
  const sh = blockFor('sh', 47390, 'all')
  assert.ok(sh.startsWith(BEGIN) && sh.trimEnd().endsWith(END))
  assert.match(sh, /command curl -fsS -m 1 --noproxy '\*' http:\/\/127\.0\.0\.1:47390\/__agy-native\/health 2>\/dev\/null \|\|\n/)
  assert.match(sh, /command wget -qO- -T 1 -t 1 --no-proxy http:\/\/127\.0\.0\.1:47390\/__agy-native\/health 2>\/dev\/null\)/)
  assert.match(sh, /\*'"name":"magpie-agy-native"'\*\) export CLOUD_CODE_URL=http:\/\/127\.0\.0\.1:47390/)
  assert.match(sh, /^case \$- in\n\*i\*\)$/m)
  assert.doesNotMatch(sh, /ANTIGRAVITY_RESOLVING_ENVIRONMENT/)
  assert.match(blockFor('sh', 47390, 'app'), /^if \[ -n "\$\{ANTIGRAVITY_RESOLVING_ENVIRONMENT-\}" \]; then$/m)
  const fish = blockFor('fish', 47390, 'app')
  assert.match(fish, /^if set -q ANTIGRAVITY_RESOLVING_ENVIRONMENT; and begin$/m)
  assert.match(fish, /end \| string match -q -- '\*"name":"magpie-agy-native"\*'/)
  assert.match(blockFor('fish', 47390, 'all'), /^if status is-interactive; and begin$/m)
  assert.match(blockFor('fish', 1, 'all'), /set -gx CLOUD_CODE_URL http:\/\/127\.0\.0\.1:1/)
})

// Runs the block in a shell of its own, interactive as a terminal's and the app's
// (`-i`, reading no profile of the user's) or not, and says what it left
// CLOUD_CODE_URL as, and what the shell wrote to stderr. PATH is the test's unless
// env sets one.
async function runBlock(shell, block, env = {}, { interactive = true } = {}) {
  const rc = path.join(tmp(), 'rc')
  const fish = path.basename(shell) === 'fish'
  fs.writeFileSync(rc, block + (fish
    ? 'if set -q CLOUD_CODE_URL; echo "url=$CLOUD_CODE_URL"; else; echo url=unset; end\n'
    : 'echo "url=${CLOUD_CODE_URL-unset}"\n'))
  const flags = { zsh: ['-f'], bash: ['--norc'], fish: ['--no-config'] }[path.basename(shell)] || []
  const { stdout, stderr } = await run(shell, [...flags, ...(interactive ? ['-i'] : []), rc], { env: { PATH: process.env.PATH, ...env } })
  return { url: stdout.trim().split('\n').pop(), stderr }
}
const exported = (...args) => runBlock(...args).then(r => r.url)
const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash', '/bin/zsh'].filter(fs.existsSync)
const FISH = ['/usr/bin/fish', '/opt/homebrew/bin/fish', '/usr/local/bin/fish'].filter(fs.existsSync).slice(0, 1)
const blocksFor = (port, scope) => [
  ...SHELLS.map(shell => [shell, blockFor('sh', port, scope)]),
  ...FISH.map(shell => [shell, blockFor('fish', port, scope)]),
]

test('the block is valid shell and exports nothing while the endpoint is down', async () => {
  for (const [shell, block] of blocksFor(9, 'all')) assert.equal(await exported(shell, block), 'url=unset', shell)
  // and in a profile with errexit and pipefail on
  const strict = 'set -e\n(set -o pipefail) 2>/dev/null && set -o pipefail\n' + blockFor('sh', 9, 'all')
  for (const shell of SHELLS) assert.equal(await exported(shell, strict), 'url=unset', shell)
})

test('app scope tolerates nounset in a terminal without the app marker', async () => {
  const block = 'set -u\n' + blockFor('sh', 9, 'app')
  for (const shell of SHELLS) {
    const { url, stderr } = await runBlock(shell, block)
    assert.equal(url, 'url=unset', shell)
    assert.doesNotMatch(stderr, /ANTIGRAVITY_RESOLVING_ENVIRONMENT/, shell)
  }
})

test('another program on the port gets no CLOUD_CODE_URL, and so no Google token', async t => {
  // a web dev server's catch-all route answers 200 to any path
  const others = [
    http.createServer((req, res) => res.end('<!doctype html><title>dev server</title>')),
    http.createServer((req, res) => res.end('{"ok":true,"name":"something-else"}')),
  ]
  t.after(() => others.forEach(server => server.close()))
  for (const server of others) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    for (const [shell, block] of blocksFor(server.address().port, 'all')) assert.equal(await exported(shell, block), 'url=unset', shell)
  }
})

async function endpoint(t) {
  const dir = tmp()
  const stateFile = path.join(dir, 'agy-native.json')
  fs.writeFileSync(stateFile, '{}')
  const proxy = createProxy({ stateFile, dataDir: path.join(dir, 'data'), options: { upstream: 'http://127.0.0.1:9' } })
  const { port } = await proxy.listen(0)
  t.after(() => proxy.close())
  return port
}

test('the endpoint itself gets CLOUD_CODE_URL set, with the scope the option asks', async t => {
  const port = await endpoint(t)
  const url = `url=http://127.0.0.1:${port}`
  for (const [shell, block] of blocksFor(port, 'all')) {
    assert.equal(await exported(shell, block), url, `${shell}: a terminal`)
    assert.equal(await exported(shell, block, {}, { interactive: false }), 'url=unset', `${shell}: not interactive, as a desktop session reading ~/.profile`)
  }
  for (const [shell, block] of blocksFor(port, 'app')) {
    assert.equal(await exported(shell, block), 'url=unset', `${shell}: app scope, in a terminal`)
    assert.equal(await exported(shell, block, { ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1' }), url, `${shell}: app scope, for the app`)
  }
  const strict = 'set -e\n(set -o pipefail) 2>/dev/null && set -o pipefail\n' + blockFor('sh', port, 'all')
  for (const shell of SHELLS) assert.equal(await exported(shell, strict), url, `${shell} with errexit and pipefail`)
})

test('with no curl the block asks with wget, and with neither it says nothing', async t => {
  const port = await endpoint(t)
  const url = `url=http://127.0.0.1:${port}`
  // the real wget where there is one (Linux), else one that hands the URL to curl
  const bin = tmp()
  const wget = process.env.PATH.split(path.delimiter).map(dir => path.join(dir, 'wget')).find(fs.existsSync)
  if (wget) {
    fs.symlinkSync(wget, path.join(bin, 'wget'))
  } else {
    fs.writeFileSync(path.join(bin, 'wget'), '#!/bin/sh\nfor a; do u=$a; done\nexec /usr/bin/curl -fsS -m 1 "$u"\n', { mode: 0o755 })
  }
  const none = tmp()
  for (const [shell, block] of blocksFor(port, 'all')) {
    assert.equal(await exported(shell, block, { PATH: bin }), url, `${shell} with wget only`)
    assert.equal(await exported(shell, block, { PATH: none }), 'url=unset', `${shell} with neither`)
  }
  // nothing on stderr when neither is there (an interactive shell may note job control)
  for (const [shell, block] of blocksFor(port, 'app')) {
    const quiet = await runBlock(shell, block, { PATH: none, ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1' }, { interactive: false })
    assert.deepEqual(quiet, { url: 'url=unset', stderr: '' }, shell)
  }
})

test('on Linux, the app, bash in a terminal and the desktop session each read the block as they should', { skip: !fs.existsSync('/bin/bash') && 'no bash' }, async t => {
  const port = await endpoint(t)
  const url = `url=http://127.0.0.1:${port}`
  const home = tmp()
  // as Ubuntu's /etc/skel has them
  fs.writeFileSync(path.join(home, '.profile'), 'if [ -n "$BASH_VERSION" ]; then\n    if [ -f "$HOME/.bashrc" ]; then\n        . "$HOME/.bashrc"\n    fi\nfi\n')
  fs.writeFileSync(path.join(home, '.bashrc'), 'case $- in\n    *i*) ;;\n      *) return;;\nesac\n')
  const profiles = profilesFor(home, '/bin/bash', {}, { platform: 'linux', scope: 'all' })
  assert.deepEqual(profiles.map(p => path.basename(p.file)), ['.profile', '.bashrc'])
  for (const p of profiles) applyBlock(p.file, blockFor(p.kind, port, 'all'), path.join(home, 'backups'))
  const env = { PATH: process.env.PATH, HOME: home }
  const say = 'echo "url=${CLOUD_CODE_URL-unset}"'
  const last = ({ stdout }) => stdout.trim().split('\n').pop()
  // Antigravity reads `$SHELL -ilc env`
  assert.equal(last(await run('/bin/bash', ['-ilc', say], { env: { ...env, ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1' } })), url, 'the app')
  assert.equal(last(await run('/bin/bash', ['-ic', say], { env })), url, 'a terminal: bash, not a login shell')
  assert.equal(last(await run('/bin/sh', ['-c', `. "$HOME/.profile"; ${say}`], { env })), 'url=unset', 'the desktop session')
})

test('withBlock adds, replaces and withoutBlock restores the file exactly', () => {
  const original = '# mine\nexport PATH="$HOME/bin:$PATH"\n'
  const once = withBlock(original, blockFor('sh', 1))
  assert.equal(once, original + '\n' + blockFor('sh', 1), 'after an empty line')
  assert.equal(withBlock(once, blockFor('sh', 1)), once, 'writing again changes nothing')
  const moved = withBlock(once, blockFor('sh', 2))
  assert.equal(moved.split(BEGIN).length, 2, 'one block only')
  assert.match(moved, /127\.0\.0\.1:2/)
  assert.equal(withoutBlock(moved), original)
  assert.equal(withoutBlock(original), original)
})

test('taking the block out gives back the bytes there were before', () => {
  const block = blockFor('sh', 47390)
  for (const original of ['', 'a', 'a\n', 'a\n\n', 'a\n\n\n', '\n', 'a\r\n', '# >>> magpie agy-native >>>\nnot closed\n']) {
    const written = withBlock(original, block)
    assert.equal(written.split(BEGIN).length, original.split(BEGIN).length + 1, JSON.stringify(original))
    assert.equal(withoutBlock(written), original, JSON.stringify(original))
  }
  // a line added after the block stays a line of its own
  assert.equal(withoutBlock('a\n\n' + block + 'b\n'), 'a\nb\n')
  assert.equal(withoutBlock('a\n' + block + 'b\n'), 'a\nb\n')
  assert.equal(withoutBlock(block + 'b\n'), 'b\n')
  // a block in the middle is rewritten where it is
  assert.equal(withBlock('a\n\n' + blockFor('sh', 1) + 'b\n', block), 'a\n\n' + block + 'b\n')
  // a block 0.1.0–0.1.10 wrote, after the file's trailing line breaks were cut to one
  assert.equal(withoutBlock('a\n\n' + block), 'a\n')
})

test('withoutBlock with a port takes out only the block that points at it', () => {
  const text = '# mine\n\n' + blockFor('sh', 47390)
  assert.equal(withoutBlock(text, 47391), text)
  assert.equal(withoutBlock(text, 4739), text)
  assert.equal(withoutBlock(text, 47390), '# mine\n')
})

test('applyBlock writes through a linked profile, keeps a backup, and takes the block out', t => {
  const dir = tmp()
  const real = path.join(dir, 'dotfiles', 'zshrc')
  fs.mkdirSync(path.dirname(real))
  fs.writeFileSync(real, 'alias ll="ls -l"', { mode: 0o640 })
  const link = path.join(dir, '.zshrc')
  try {
    fs.symlinkSync(real, link)
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('making a link needs a privilege here')
    throw error
  }
  const backups = path.join(dir, 'backups')
  assert.equal(applyBlock(link, blockFor('sh', 47390), backups, { backup: true }), true)
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is kept')
  assert.match(fs.readFileSync(real, 'utf8'), /CLOUD_CODE_URL/)
  if (process.platform !== 'win32') assert.equal(fs.statSync(real).mode & 0o777, 0o640, 'its mode is kept')
  assert.equal(applyBlock(link, blockFor('sh', 47390), backups), false)
  assert.equal(fs.readdirSync(backups).length, 1)
  assert.equal(applyBlock(link, undefined, backups, { port: 47391 }), false, "another port's endpoint leaves it")
  assert.equal(applyBlock(link, undefined, backups), true)
  assert.equal(fs.readFileSync(real, 'utf8'), 'alias ll="ls -l"', 'no line break added at the end')
  assert.equal(applyBlock(path.join(dir, 'missing'), undefined, backups), false, 'no file is made to take a block out of')
})

test('a profile the plugin made is deleted again once the block is out', () => {
  const dir = tmp()
  const backups = path.join(dir, 'backups')
  const profile = path.join(dir, '.bash_profile')
  assert.equal(applyBlock(profile, blockFor('sh', 47390), backups), true)
  assert.equal(fs.readFileSync(profile, 'utf8'), blockFor('sh', 47390))
  assert.equal(applyBlock(profile, undefined, backups), true)
  assert.equal(fs.existsSync(profile), false, 'an empty .bash_profile would hide ~/.profile from bash')
  assert.deepEqual(fs.readdirSync(backups), [])

  // one the user has since written to is theirs: only the block goes
  applyBlock(profile, blockFor('sh', 47390), backups)
  fs.appendFileSync(profile, 'export EDITOR=vim\n')
  applyBlock(profile, undefined, backups)
  assert.equal(fs.readFileSync(profile, 'utf8'), 'export EDITOR=vim\n')

  // an empty file that was there before stays
  const empty = path.join(dir, '.zshrc')
  fs.writeFileSync(empty, '')
  applyBlock(empty, blockFor('sh', 47390), backups)
  applyBlock(empty, undefined, backups)
  assert.equal(fs.readFileSync(empty, 'utf8'), '')
})

test('profilesFor picks the login shell profile and any other shell profile that is there', () => {
  const home = tmp()
  const mac = { platform: 'darwin' }
  const names = profiles => profiles.map(p => path.basename(p.file))
  assert.deepEqual(names(profilesFor(home, '/bin/zsh', {}, mac)), ['.zshrc'])
  fs.writeFileSync(path.join(home, '.profile'), '')
  assert.deepEqual(names(profilesFor(home, '/bin/bash', {}, mac)), ['.profile'])
  fs.mkdirSync(path.join(home, '.config', 'fish'), { recursive: true })
  fs.writeFileSync(path.join(home, '.config', 'fish', 'config.fish'), '')
  fs.writeFileSync(path.join(home, '.bash_profile'), '')
  assert.deepEqual(profilesFor(home, '/bin/zsh', {}, mac).map(p => [path.basename(p.file), p.kind]),
    [['.zshrc', 'sh'], ['.bash_profile', 'sh'], ['config.fish', 'fish']])
})

test('on Linux bash also gets ~/.bashrc, which its terminals read; on Windows no profile is written', () => {
  const home = tmp()
  const names = profiles => profiles.map(p => path.basename(p.file))
  fs.writeFileSync(path.join(home, '.profile'), '')
  assert.deepEqual(names(profilesFor(home, '/bin/bash', {}, { platform: 'linux' })), ['.profile', '.bashrc'])
  assert.deepEqual(names(profilesFor(home, '/bin/bash', {}, { platform: 'linux', scope: 'app' })), ['.profile'], 'the app reads the login profile')
  assert.deepEqual(names(profilesFor(home, '/usr/bin/zsh', {}, { platform: 'linux' })), ['.zshrc'])
  assert.deepEqual(profilesFor(home, '/bin/bash', {}, { platform: 'win32' }), [])
})

test('without $SHELL the login shell comes from the user database, as Antigravity reads it', () => {
  const calls = []
  const answers = { getent: 'u:x:1000:1000::/home/u:/usr/bin/fish\n', '/usr/bin/dscacheutil': 'name: u\npassword: *\nuid: 501\ngid: 20\ndir: /Users/u\nshell: /bin/zsh\n' }
  const run = (file, args) => {
    calls.push([file, ...args].join(' '))
    if (!(file in answers)) throw new Error('ENOENT')
    return answers[file]
  }
  assert.equal(loginShellOf({ SHELL: '/bin/bash' }, { platform: 'linux', uid: 1000, run }), '/bin/bash')
  assert.deepEqual(calls, [], '$SHELL is taken as it is')
  assert.equal(loginShellOf({}, { platform: 'linux', uid: 1000, run }), '/usr/bin/fish')
  assert.equal(loginShellOf({}, { platform: 'darwin', uid: 501, run }), '/bin/zsh')
  assert.deepEqual(calls, ['getent passwd 1000', '/usr/bin/dscacheutil -q user -a uid 501'])
  assert.equal(loginShellOf({}, { platform: 'win32', uid: 0, run }), '')
  // no getent: /etc/passwd
  const passwd = path.join(tmp(), 'passwd')
  fs.writeFileSync(passwd, 'root:x:0:0:root:/root:/bin/sh\nu:x:1000:1000::/home/u:/bin/bash\nv:x:1001:1001::/home/v:nologin\n')
  const none = () => { throw new Error('ENOENT') }
  assert.equal(loginShellOf({}, { platform: 'linux', uid: 1000, run: none, passwd }), '/bin/bash')
  assert.equal(loginShellOf({}, { platform: 'linux', uid: 1001, run: none, passwd }), '', 'not a path')
  assert.equal(loginShellOf({}, { platform: 'linux', uid: 1002, run: none, passwd }), '')
})

test("this computer's own user database names a login shell", { skip: process.platform === 'win32' && 'no login shell on Windows' }, () => {
  assert.match(loginShellOf({}), /^\/\S+$/)
})
