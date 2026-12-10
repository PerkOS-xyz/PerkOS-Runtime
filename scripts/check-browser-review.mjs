import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'

const folder = mkdtempSync(join(tmpdir(), 'perkos-browser-review-'))
try {
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'perkos-browser-review', main: 'entry.mjs' }))
  const fixture = new URL('../tests/desktop/browser-review.ts', import.meta.url)
  writeFileSync(join(folder, 'entry.mjs'), `
    import { tsImport } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}
    await tsImport(${JSON.stringify(fixture.href)}, import.meta.url)
  `)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(electron, [`--user-data-dir=${join(folder, 'profile')}`, folder], {
    env, stdio: 'inherit', timeout: 120_000, killSignal: 'SIGKILL',
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
