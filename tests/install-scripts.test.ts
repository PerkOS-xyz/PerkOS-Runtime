import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))

// A newer npm warns about an install script that package.json does not name, and the app's own update
// treats that warning as a failed install: the computer then stays on its old version.
it('names every package that has an install script', () => {
  const named = Object.keys(read('package.json').allowScripts as Record<string, boolean>)
  const packages = read('package-lock.json').packages as Record<string, { hasInstallScript?: boolean }>
  const withScript = Object.entries(packages)
    .filter(([, entry]) => entry.hasInstallScript === true)
    .map(([path]) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length))
  expect([...new Set(withScript)].filter(name => !named.includes(name))).toEqual([])
})
