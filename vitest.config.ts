import { defineConfig } from 'vitest/config'

// App-launched checks can inherit production mode. Vite and React both need test mode.
process.env.NODE_ENV = 'test'

export default defineConfig({
  test: { setupFiles: ['./tests/browser-storage.setup.js'] },
})
