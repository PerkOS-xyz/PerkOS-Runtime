import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { setupFiles: ['./tests/browser-storage.setup.js'] },
})
