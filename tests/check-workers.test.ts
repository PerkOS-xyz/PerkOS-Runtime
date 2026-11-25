import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CheckLine } from '../src/main/core/check-line'
import { limitedCommand, runChecks } from '../src/main/core/proof'
import * as shell from '../src/main/core/shell'

let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'check-workers-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const scripts = (values: Record<string, string>) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: values }))

it('honors this repository’s test worker limit when PerkOS runs npm test', async () => {
  expect(await limitedCommand(process.cwd(), 'npm test', 8)).toBe('npm test')
})

it('keeps a lower configured Runtime cap when a merger check reserves four workers', async () => {
  const line = new CheckLine({ cores: () => 16, load: () => 0 })
  line.choose(1)
  expect(line.status().workers).toBe(4)
  vi.stubEnv('PERKOS_TEST_MAX_WORKERS', '1')
  const runShell = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 0, signal: null, timedOut: false, output: '' })
  try {
    const proof = await line.run({ code: 'merge', kind: 'merge' }, ({ workers }) => runChecks({
      folder: process.cwd(), full: true, workers, measureWorkers: true,
      checks: [{ label: 'Tests', command: 'npm test' }],
    }))
    expect(proof[0]).toMatchObject({ status: 'passed' })
    expect(runShell).toHaveBeenCalledWith(expect.objectContaining({
      command: 'npm test',
      env: expect.objectContaining({ PERKOS_TEST_MAX_WORKERS: '1' }),
    }))
  } finally {
    runShell.mockRestore()
    vi.unstubAllEnvs()
  }
})

it('passes Vitest and Jest the worker limit of the slot', async () => {
  scripts({ test: 'vitest run', jest: 'jest', typecheck: 'tsc --noEmit' })
  mkdirSync(join(dir, 'node_modules', 'vitest'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'vitest', 'package.json'), '{"version":"3.0.0"}')
  expect(await limitedCommand(dir, 'npm test', 6)).toBe('npm test -- --maxWorkers=6')
  expect(await limitedCommand(dir, 'pnpm test', 4)).toBe('pnpm test --maxWorkers=4')
  expect(await limitedCommand(dir, 'npm run jest', 1)).toBe('npm run jest -- --maxWorkers=1')
  expect(await limitedCommand(dir, 'npx vitest run', 3)).toBe('npx vitest run --maxWorkers=3')
})

it('sets a minimum for Vitest 2', async () => {
  scripts({ test: 'vitest run' })
  mkdirSync(join(dir, 'node_modules', 'vitest'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'vitest', 'package.json'), '{"version":"2.1.9"}')
  expect(await limitedCommand(dir, 'npm test', 2)).toBe('npm test -- --maxWorkers=2 --minWorkers=1')
})

it.each([
  ['missing package file', undefined],
  ['malformed package file', '{'],
  ['unparseable version', '{"version":"unknown"}'],
])('sets only a maximum for Vitest with a %s', async (_description, contents) => {
  scripts({ test: 'vitest run' })
  if (contents !== undefined) {
    mkdirSync(join(dir, 'node_modules', 'vitest'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'vitest', 'package.json'), contents)
  }
  expect(await limitedCommand(dir, 'npm test', 2)).toBe('npm test -- --maxWorkers=2')
})

it('leaves other commands, and a limit the project sets itself, unchanged', async () => {
  scripts({ test: 'vitest run --maxWorkers=2', serial: 'jest --runInBand', one: 'vitest run --no-file-parallelism', typecheck: 'tsc --noEmit', lint: 'eslint .' })
  expect(await limitedCommand(dir, 'npm test', 6)).toBe('npm test')
  expect(await limitedCommand(dir, 'npm run serial', 6)).toBe('npm run serial')
  expect(await limitedCommand(dir, 'npm run one', 6)).toBe('npm run one')
  expect(await limitedCommand(dir, 'npm run typecheck', 6)).toBe('npm run typecheck')
  expect(await limitedCommand(dir, 'pytest', 6)).toBe('pytest')
  expect(await limitedCommand(dir, 'npm test && echo done', 6)).toBe('npm test && echo done')
  expect(await limitedCommand(dir, 'npm test', undefined)).toBe('npm test')
})

it('leaves a limit the project sets in its test config unchanged', async () => {
  scripts({ test: 'vitest run', unit: 'vitest run --config vitest.unit.config.ts' })
  expect(await limitedCommand(dir, 'npm test', 12)).toBe('npm test -- --maxWorkers=12')
  writeFileSync(join(dir, 'vitest.unit.config.ts'), "export default { test: { pool: 'forks', poolOptions: { forks: { singleFork: true } } } }")
  expect(await limitedCommand(dir, 'npm run unit', 12)).toBe('npm run unit')
  writeFileSync(join(dir, 'vitest.config.ts'), 'export default { test: { maxWorkers: 1 } }')
  expect(await limitedCommand(dir, 'npm test', 12)).toBe('npm test')
  rmSync(join(dir, 'vitest.config.ts'))
  writeFileSync(join(dir, 'vite.config.mjs'), 'export default { test: { fileParallelism: false } }')
  expect(await limitedCommand(dir, 'npm test', 12)).toBe('npm test')
})

it('leaves a Jest limit in jest.config or in package.json unchanged', async () => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' }, jest: { maxWorkers: 2 } }))
  expect(await limitedCommand(dir, 'npm test', 8)).toBe('npm test')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' }, jest: { testEnvironment: 'node' } }))
  expect(await limitedCommand(dir, 'npm test', 8)).toBe('npm test -- --maxWorkers=8')
  writeFileSync(join(dir, 'jest.config.js'), "module.exports = { maxWorkers: '50%' }")
  expect(await limitedCommand(dir, 'npm test', 8)).toBe('npm test')
})
