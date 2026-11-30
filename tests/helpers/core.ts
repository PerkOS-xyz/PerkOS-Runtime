import { vi } from 'vitest'

// Keep computer labels and request sizes independent of the machine running the tests.
vi.mock('../../src/main/core/computer', () => ({ computerName: () => 'Test computer' }))
