import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import { readBuildVersion, readReleaseBuild } from './src/main/build-version'

/** The dev server injects an inline React Refresh script that the production CSP would block. */
const devCsp: Plugin = {
  name: 'perkos-dev-csp',
  apply: 'serve',
  transformIndexHtml: html => html.replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, ''),
}

const release = process.env['PERKOS_RELEASE_BUILD']
const { version, commit: versionCommit, date: versionDate } = release === undefined
  ? readBuildVersion(resolve('.'))
  : readReleaseBuild(resolve('.'), release)

export default defineConfig({
  main: {
    define: { __PERKOS_VERSION__: JSON.stringify(version), __PERKOS_COMMIT__: JSON.stringify(versionCommit), __PERKOS_DATE__: JSON.stringify(versionDate) },
    build: {
      rollupOptions: { input: resolve('src/main/index.ts') },
    },
  },
  preload: {
    build: {
      // A sandboxed preload must be CommonJS.
      rollupOptions: {
        input: resolve('src/preload/index.ts'),
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react(), devCsp],
    build: {
      rollupOptions: { input: resolve('src/renderer/index.html') },
    },
  },
})
