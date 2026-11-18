/**
 * A project's commands and an agent's programs start without the app's own build mode: an app that runs from its
 * built files (NODE_ENV=production) must not make `npm ci` leave out a project's development dependencies.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentEnvironment } from '../src/main/core/agent-env'
import { updateEnvironment } from '../src/main/core/auto-update'
import { cliLines, runCli } from '../src/main/core/cli'
import { projectEnvironment, saysBuildMode } from '../src/main/core/project-env'
import { runChecks } from '../src/main/core/proof'
import { runShell } from '../src/main/core/shell'
import { environment } from '../src/main/core/terminals'
import { heldEnvironment, heldSubprocess } from '../src/main/engine/held-subprocess'

/** Every spelling of the build mode an app restarted from its built files, or started by npm, may carry. */
const MODE = ['NODE_ENV', 'npm_config_production', 'npm_config_omit', 'npm_config_only', 'NPM_CONFIG_PRODUCTION', 'NPM_CONFIG_OMIT', 'NPM_CONFIG_ONLY']

/** Prints the build mode names a program was started with, and one variable that is none of them. */
const SHOW = "console.log(JSON.stringify({ mode: Object.keys(process.env).filter(name => /^(node_env|npm_config_(production|omit|only))$/i.test(name)).sort(), editor: process.env.EDITOR, node: process.env.NODE_ENV }))"

let dir: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-project-env-')))
  // The app as an update leaves it: restarted from its built files.
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('npm_config_omit', 'dev')
  vi.stubEnv('NPM_CONFIG_PRODUCTION', 'true')
  vi.stubEnv('EDITOR', 'vi')
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('the environment of a project command', () => {
  it('is the given one without NODE_ENV and the npm settings that mean production, in either case', () => {
    for (const name of [...MODE, 'Node_Env', 'npm_config_OMIT']) expect(saysBuildMode(name), name).toBe(true)
    for (const name of ['NODE_ENVIRONMENT', 'MY_NODE_ENV', 'NODE_OPTIONS', 'npm_config_registry', 'npm_config_omit_lockfile', 'npm_config_cache', 'CI', 'PATH']) expect(saysBuildMode(name), name).toBe(false)

    const source: NodeJS.ProcessEnv = { ...Object.fromEntries(MODE.map(name => [name, 'production'])), PATH: '/usr/bin', CI: '1', npm_config_registry: 'https://registry.example.com/' }
    expect(projectEnvironment(source)).toEqual({ PATH: '/usr/bin', CI: '1', npm_config_registry: 'https://registry.example.com/' })
    // A copy: the environment it started from is as it was.
    expect(source['NODE_ENV']).toBe('production')
  })

  it('starts from the app\'s own when none is given, and leaves the app\'s as it is', () => {
    const env = projectEnvironment()
    expect(Object.keys(env).filter(saysBuildMode)).toEqual([])
    expect(env['EDITOR']).toBe('vi')
    expect(process.env['NODE_ENV']).toBe('production')
    expect(process.env['npm_config_omit']).toBe('dev')
  })
})

describe('an app that runs from its built files', () => {
  it('runs a project\'s checks without its build mode, so an install keeps the development dependencies', async () => {
    writeFileSync(join(dir, 'show.js'), SHOW)
    // What npm itself would leave out of an install started here: only its answer, without its warnings.
    writeFileSync(join(dir, 'omit.cjs'), "console.log(JSON.stringify({ omit: require('node:child_process').execSync('npm config get omit', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }))")
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ checks: [{ label: 'Typecheck', command: 'node show.js' }, { label: 'Install', command: 'node omit.cjs' }] }))
    const [shown, omit] = await runChecks({ folder: dir, full: true })
    expect(shown?.status).toBe('passed')
    expect(JSON.parse(shown?.note ?? '')).toEqual({ mode: [], editor: 'vi' })
    // With the app's NODE_ENV npm answers "dev", and `npm ci` leaves out the type checker and the test runner.
    expect(omit?.status, omit?.note).toBe('passed')
    expect(JSON.parse(omit?.note ?? '')).toEqual({ omit: '' })
    // The app goes on as it was.
    expect(process.env['NODE_ENV']).toBe('production')
  }, 30_000)

  it('runs a setup command the same way, and lets the caller set a mode of its own', async () => {
    writeFileSync(join(dir, 'show.js'), SHOW)
    expect(JSON.parse((await runShell({ command: 'node show.js', cwd: dir })).output)).toEqual({ mode: [], editor: 'vi' })
    expect(JSON.parse((await runShell({ command: 'node show.js', cwd: dir, env: { NODE_ENV: 'test' } })).output)).toEqual({ mode: ['NODE_ENV'], editor: 'vi', node: 'test' })
  })

  it('starts an agent\'s turn and a vendor\'s own commands without its build mode', async () => {
    const lines: unknown[] = []
    for await (const line of cliLines(process.execPath, ['-e', SHOW], { cwd: dir, signal: AbortSignal.timeout(10_000) })) lines.push(line)
    expect(lines).toEqual([{ mode: [], editor: 'vi' }])
    // What the caller gives a turn is its own to give.
    const given: unknown[] = []
    for await (const line of cliLines(process.execPath, ['-e', SHOW], { cwd: dir, signal: AbortSignal.timeout(10_000), env: { NODE_ENV: 'test' } })) given.push(line)
    expect(given).toEqual([{ mode: ['NODE_ENV'], editor: 'vi', node: 'test' }])
    // The vendor's version, sign-in and update commands.
    expect(JSON.parse((await runCli(process.execPath, ['-e', SHOW])).stdout)).toEqual({ mode: [], editor: 'vi' })
    // Git, a review's tree and every other program started for agent code share this environment.
    const isolated = agentEnvironment()
    try {
      expect(Object.keys(isolated.env).filter(saysBuildMode)).toEqual([])
      expect(isolated.withheld.filter(saysBuildMode)).toEqual([])
    } finally { isolated.dispose() }
  })

  it.skipIf(process.platform === 'win32')('starts what the built-in engine runs for an agent without its build mode', async () => {
    const marks = heldEnvironment({ GIVEN: 'by-the-engine' }, join(dir, 'no-github'), { NODE_ENV: 'production', NPM_CONFIG_OMIT: 'dev', EDITOR: 'vi' })
    expect(marks).toMatchObject({ GIVEN: 'by-the-engine' })
    expect('NODE_ENV' in marks && marks['NODE_ENV'] === undefined).toBe(true)
    expect('NPM_CONFIG_OMIT' in marks && marks['NPM_CONFIG_OMIT'] === undefined).toBe(true)
    expect('EDITOR' in marks).toBe(false)
    // A mode the engine itself gives a program stays.
    expect(heldEnvironment({ NODE_ENV: 'test' }, join(dir, 'no-github'), { NODE_ENV: 'production' })['NODE_ENV']).toBe('test')

    const ctx = new Context()
    await ctx.plugin(heldSubprocess(join(dir, 'no-github')))
    const service = ctx.get('subprocess') as unknown as LocalSubprocessRuntime
    try {
      const handle = service.spawn({ argv: [process.execPath, '-e', SHOW], cwd: dir, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000 })
      let text = ''
      handle.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
      await handle.done
      expect(JSON.parse(text)).toEqual({ mode: [], editor: 'vi' })
    } finally { await ctx.fiber.dispose() }
  })

  it('opens the person\'s terminal and runs its own update without its build mode', () => {
    expect(Object.keys(environment()).filter(saysBuildMode)).toEqual([])
    expect(environment()['EDITOR']).toBe('vi')
    expect(Object.keys(updateEnvironment()).filter(saysBuildMode)).toEqual([])
    expect(updateEnvironment()['EDITOR']).toBe('vi')
  })
})
