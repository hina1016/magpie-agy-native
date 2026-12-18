// Reproducibly build the standard-library Go forwarder for each supported platform.
// Uses a cached official toolchain or GO_ROOT, never a random Go on PATH.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { buildEnv, utilityEnv } from '../lib/child-env.mjs'
import { system32 } from '../lib/winenv.mjs'

const VERSION = 'go1.27.4'
const HASHES = {
  'darwin-arm64': '91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4',
  'darwin-amd64': '2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43',
  'linux-amd64': '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840',
  'linux-arm64': '3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92',
  'windows-amd64': '178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e',
  'windows-arm64': '9e7a72565792b8ab370b37ac9ac109799237abacb39ff2f541c438b963c0cc64',
}
const TARGETS = [
  ['darwin', 'arm64'], ['darwin', 'x64'],
  ['linux', 'arm64'], ['linux', 'x64'],
  ['win32', 'arm64'], ['win32', 'x64'],
]
const root = fileURLToPath(new URL('../', import.meta.url))
// Kept per user, not per copy of the source: npm publish builds again in an export of
// the release tag (prepack), which then finds the same toolchain instead of fetching it.
const cache = process.env.AGY_NATIVE_TOOLCACHE || path.join(os.homedir(), '.cache', 'magpie-agy-native', 'toolchain')
const hostOS = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform]
const hostArch = { arm64: 'arm64', x64: 'amd64' }[process.arch]
const hostKey = `${hostOS}-${hostArch}`
const args = process.argv.slice(2)
const check = args.includes('--check')
const current = args.includes('--current')
const expected = TARGETS.map(([platform, arch]) => `agy-native-forwarder-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`)
if (check) {
  for (const name of expected) {
    if (!fs.existsSync(path.join(root, 'native', name))) throw new Error(`missing native/${name}; run npm run build:native`)
  }
  console.log('All six Go forwarders are present.')
  process.exit(0)
}
if (!HASHES[hostKey] && !process.env.GO_ROOT) throw new Error(`Add the official SHA-256 for Go on ${hostKey} before using it as a build host`)

function run(file, args, options) {
  return execFileSync(file, args, { stdio: 'inherit', env: utilityEnv(), ...options })
}
function download(url, destination) {
  return fetch(url).then(async response => {
    if (!response.ok) throw new Error(`${url}: ${response.status}`)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    await pipeline(response.body, fs.createWriteStream(destination))
  })
}
async function go() {
  if (process.env.GO_ROOT) return path.join(process.env.GO_ROOT, 'bin', hostOS === 'windows' ? 'go.exe' : 'go')
  const executable = hostOS === 'windows' ? 'go.exe' : 'go'
  const directory = path.join(cache, VERSION, 'go')
  const binary = path.join(directory, 'bin', executable)
  if (!fs.existsSync(binary)) {
    const extension = hostOS === 'windows' ? 'zip' : 'tar.gz'
    const archive = path.join(cache, `${VERSION}.${hostOS}-${hostArch}.${extension}`)
    if (!fs.existsSync(archive)) await download(`https://go.dev/dl/${VERSION}.${hostOS}-${hostArch}.${extension}`, archive)
    const actual = createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
    if (actual !== HASHES[hostKey]) throw new Error(`Go archive SHA-256 mismatch: ${actual}`)
    fs.mkdirSync(path.dirname(directory), { recursive: true })
    if (hostOS === 'windows') {
      const quote = value => `'` + String(value).replaceAll("'", "''") + `'`
      run(system32('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-Command', `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${quote(archive)}, ${quote(path.dirname(directory))})`])
    } else {
      run('tar', ['-xzf', archive, '-C', path.dirname(directory)])
    }
  }
  return binary
}

const goBinary = await go()
const compilerEnv = {
  ...buildEnv(),
  GOCACHE: path.join(cache, 'build'),
  GOPATH: path.join(cache, 'gopath'),
  GOMODCACHE: path.join(cache, 'mod'),
  CGO_ENABLED: '0',
  GOTOOLCHAIN: 'local',
  GOENV: 'off',
}
fs.mkdirSync(path.join(root, 'native'), { recursive: true })
const hashes = {}
for (const [platform, arch] of TARGETS) {
  if (current && (platform !== process.platform || arch !== process.arch)) continue
  const name = `agy-native-forwarder-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
  run(goBinary, ['build', '-buildvcs=false', '-trimpath', '-ldflags=-s -w -buildid=', '-o', path.join(root, 'native', name), '.'], {
    cwd: path.join(root, 'native-src'),
    env: { ...compilerEnv, GOOS: platform === 'win32' ? 'windows' : platform, GOARCH: arch === 'x64' ? 'amd64' : arch },
  })
  const bytes = fs.readFileSync(path.join(root, 'native', name))
  hashes[name] = createHash('sha256').update(bytes).digest('hex')
  if (platform !== 'win32') fs.chmodSync(path.join(root, 'native', name), 0o755)
}
if (!current) {
  const temporary = path.join(root, 'native', 'SHA256SUMS.' + process.pid + '.tmp')
  fs.writeFileSync(temporary, Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)).map(([name, hash]) => `${hash}  ${name}`).join('\n') + '\n')
  fs.renameSync(temporary, path.join(root, 'native', 'SHA256SUMS'))
}
console.log(`Built ${Object.keys(hashes).length} forwarder(s) with ${VERSION}.`)
