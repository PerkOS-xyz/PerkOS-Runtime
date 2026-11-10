import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runChecks } from '../src/main/core/proof'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'

it('scrubs credentials from edited project checks and setup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-check-env-'))
  vi.stubEnv('GH_TOKEN', 'host-token')
  vi.stubEnv('GITHUB_TOKEN', 'host-token')
  const command = `node -e "process.exit(process.env.GH_TOKEN === 'perkos-agent-has-no-github-access' && !process.env.GITHUB_TOKEN && process.env.GH_CONFIG_DIR ? 0 : 1)"`
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: command } }))
    expect((await runChecks({ folder: dir, full: false }))[0]?.status).toBe('passed')
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ setup: command }))
    await runWorktreeSetup({ projectRoot: dir, worktreePath: dir, allow: () => true })
    expect(process.env.GH_TOKEN).toBe('host-token')
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})
