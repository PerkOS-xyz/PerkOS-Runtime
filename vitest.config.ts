import { defineConfig } from 'vitest/config'

// The desktop app may launch checks with NODE_ENV=production. React's test
// helpers require its development build, including in isolated test workers.
process.env.NODE_ENV = 'test'

export default defineConfig({
  test: { env: { NODE_ENV: 'test' }, setupFiles: ['./tests/browser-storage.setup.js'] },
})
