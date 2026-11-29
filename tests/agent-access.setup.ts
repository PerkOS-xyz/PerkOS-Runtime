import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'

// Board fixtures script their task runtime turns. Keep background probes from consuming them.
vi.mock('../src/main/core/agent-access', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/agent-access')>(),
  runAgentAccess: vi.fn(async () => { throw new Error('Access probe disabled in board fixtures.') }),
}))

export function accessProbeFolders() {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-access-'))
  const original = join(dataDir, 'original')
  const copies = join(dataDir, 'copies')
  mkdirSync(original)
  return { dataDir, original, copies, dispose: () => rmSync(dataDir, { recursive: true, force: true }) }
}

export function accessProbeFile(prompt: string): string {
  const file = /Read (perkos-access-[\w-]+\.txt)/.exec(prompt)?.[1]
  if (file === undefined) throw new Error('The prompt did not name an access probe file.')
  return file
}
