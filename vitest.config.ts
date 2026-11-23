import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

// The desktop app may launch checks with NODE_ENV=production. React's test
// helpers require its development build, including in isolated test workers.
process.env.NODE_ENV = 'test'

export default defineConfig({
  test: {
    // A worker can also spawn Git and Node processes or run a TypeScript compiler.
    // Leave capacity for those children and checks running in other worktrees.
    maxWorkers: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2), Number(process.env.PERKOS_TEST_MAX_WORKERS) || Infinity)),
    env: { NODE_ENV: 'test' },
    setupFiles: ['./tests/browser-storage.setup.js', './tests/machine-load.setup.ts'],
  },
})
