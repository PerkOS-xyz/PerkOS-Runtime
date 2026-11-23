import { vi } from 'vitest'

// A busy test host must not park builders in tests that exercise unrelated work.
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  loadavg: vi.fn(() => [0, 0, 0]),
}))
