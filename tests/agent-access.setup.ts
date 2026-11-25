import { vi } from 'vitest'

// Board fixtures script their task runtime turns. Keep background probes from consuming them.
vi.mock('../src/main/core/agent-access', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/agent-access')>(),
  runAgentAccess: vi.fn(async () => { throw new Error('Access probe disabled in board fixtures.') }),
}))
