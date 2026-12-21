import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

const home = mkdtempSync('/tmp/anc-')
try {
  const env = { HOME: home, TMPDIR: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
  for (const args of [['scripts/boundaries.mjs', '--built'], ['--test', '--test-concurrency=1', 'test/*.test.mjs']]) {
    const r = spawnSync(process.execPath, args, { env, stdio: 'inherit' })
    if (r.status !== 0) { process.exitCode = 1; break }
  }
} finally { rmSync(home, { recursive: true, force: true }) }
