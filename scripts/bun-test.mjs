// Runs the tests under Bun, as magpie runs the plugin; npm test runs them under node first,
// then here. Uses `bun` from PATH (as in CI), else the newest Bun magpie keeps in
// ~/.cache/magpie/bun. Only ./test/: Bun reads a bare `test/` as a filter, which also
// matches the tests of other folders under this one.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function magpieBun() {
  const dir = path.join(os.homedir(), '.cache', 'magpie', 'bun')
  let versions = []
  try {
    versions = fs.readdirSync(dir).filter(v => /^\d+\.\d+\.\d+$/.test(v))
  } catch {}
  const order = v => v.split('.').map(n => n.padStart(6, '0')).join('.')
  for (const version of versions.sort((a, b) => order(b).localeCompare(order(a)))) {
    for (const name of ['magpie-bun', 'magpie-bun.exe']) {
      if (fs.existsSync(path.join(dir, version, name))) return path.join(dir, version, name)
    }
  }
}

const bun = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0 ? 'bun' : magpieBun()
if (!bun) {
  console.error('No Bun found: install bun, or start magpie once, which keeps one in ~/.cache/magpie/bun.')
  process.exit(1)
}
const { status } = spawnSync(bun, ['test', './test/', ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(status ?? 1)
