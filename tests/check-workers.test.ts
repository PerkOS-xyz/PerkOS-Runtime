import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { limitedCommand } from '../src/main/core/proof'

let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'check-workers-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const scripts = (values: Record<string, string>) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: values }))

it('passes Vitest and Jest the worker limit of the slot', async () => {
  scripts({ test: 'vitest run', jest: 'jest', typecheck: 'tsc --noEmit' })
  expect(await limitedCommand(dir, 'npm test', 6)).toBe('npm test -- --maxWorkers=6')
  expect(await limitedCommand(dir, 'pnpm test', 4)).toBe('pnpm test --maxWorkers=4')
  expect(await limitedCommand(dir, 'npm run jest', 1)).toBe('npm run jest -- --maxWorkers=1')
  expect(await limitedCommand(dir, 'npx vitest run', 3)).toBe('npx vitest run --maxWorkers=3')
})

it('leaves other commands, and a limit the project sets itself, unchanged', async () => {
  scripts({ test: 'vitest run --maxWorkers=2', typecheck: 'tsc --noEmit', lint: 'eslint .' })
  expect(await limitedCommand(dir, 'npm test', 6)).toBe('npm test')
  expect(await limitedCommand(dir, 'npm run typecheck', 6)).toBe('npm run typecheck')
  expect(await limitedCommand(dir, 'pytest', 6)).toBe('pytest')
  expect(await limitedCommand(dir, 'npm test && echo done', 6)).toBe('npm test && echo done')
  expect(await limitedCommand(dir, 'npm test', undefined)).toBe('npm test')
})
