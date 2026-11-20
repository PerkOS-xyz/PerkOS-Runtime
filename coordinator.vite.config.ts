import { isBuiltin } from 'node:module'
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    target: 'node22',
    outDir: 'out/coordinator',
    lib: { entry: 'src/coordinator/index.ts', formats: ['cjs'], fileName: () => 'index.cjs' },
    rollupOptions: {
      // Bundle ws so the unpacked entry runs independently of app.asar.
      external: id => isBuiltin(id) || id === 'bufferutil' || id === 'utf-8-validate',
    },
  },
  resolve: { conditions: ['node', 'import'] },
})
