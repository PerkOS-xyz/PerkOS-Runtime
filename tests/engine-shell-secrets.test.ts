/**
 * A program the built-in engine starts for an agent, its shell first of all, gets the app's environment without
 * the variables that hold a secret, and no GitHub sign-in: the same rule as a subscription's turn.
 */
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DshKernel } from '../src/main/engine/dsh'
import { heldEnvironment, heldSubprocess } from '../src/main/engine/held-subprocess'

let dir: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-engine-shell-')))
  vi.stubEnv('NPM_TOKEN', 'npm-value')
  vi.stubEnv('DATABASE_URL', 'postgres://cafe:two-tables@db.example.com/menu')
  vi.stubEnv('MYSQL_PWD', 'two-tables')
  vi.stubEnv('GH_TOKEN', 'host-token')
  vi.stubEnv('GITHUB_TOKEN', 'host-token')
  vi.stubEnv('EDITOR', 'vi')
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const SHOW = 'printf "%s|%s|%s|%s|%s|%s|%s|%s" "${NPM_TOKEN:-none}" "${DATABASE_URL:-none}" "${MYSQL_PWD:-none}" "$GH_TOKEN" "${GITHUB_TOKEN:-none}" "$GH_CONFIG_DIR" "$EDITOR" "${GIVEN:-none}"'

/** Start one program through a subprocess service and read what it printed. */
async function shown(service: { spawn: LocalSubprocessRuntime['spawn'] }, env?: NodeJS.ProcessEnv): Promise<string> {
  const handle = service.spawn({ argv: ['/bin/sh', '-c', SHOW], cwd: dir, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000, ...(env === undefined ? {} : { env }) })
  let text = ''
  handle.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
  await handle.done
  return text
}

it('takes the app\'s secrets and its GitHub sign-in out of what the engine starts, and leaves the rest', async () => {
  const none = join(dir, 'no-github')
  const ctx = new Context()
  await ctx.plugin(heldSubprocess(none))
  const service = ctx.get('subprocess') as unknown as LocalSubprocessRuntime
  try {
    expect(await shown(service)).toBe(`none|none|none|perkos-agent-has-no-github-access|none|${none}|vi|none`)
    // What the engine itself gives a program stays; a token it was handed for GitHub does not.
    expect(await shown(service, { GIVEN: 'by-the-engine', GH_TOKEN: 'a-token', GITHUB_TOKEN: 'a-token', GH_CONFIG_DIR: '/the/persons/own' })).toBe(`none|none|none|perkos-agent-has-no-github-access|none|${none}|vi|by-the-engine`)
    // The app's own environment is as it was.
    expect(process.env['NPM_TOKEN']).toBe('npm-value')
  } finally { await ctx.fiber.dispose() }
})

it('is stricter than the service the engine ships with, which lets these through', async () => {
  const ctx = new Context()
  await ctx.plugin(LocalSubprocessRuntime)
  try {
    // By name it removes the token; the address with a password, the password under a short name and the
    // person's GitHub settings folder go through.
    const plain = await shown(ctx.get('subprocess') as unknown as LocalSubprocessRuntime)
    expect(plain.split('|').slice(0, 3)).toEqual(['none', 'postgres://cafe:two-tables@db.example.com/menu', 'two-tables'])
  } finally { await ctx.fiber.dispose() }
})

it('marks each secret of the app as gone and puts GitHub\'s placeholders last', () => {
  const source = { PATH: '/usr/bin', NPM_TOKEN: 'x', DATABASE_URL: 'postgres://a:b@c/d', GH_TOKEN: 'host' }
  expect(heldEnvironment<string | undefined>({ GIVEN: '1', GH_TOKEN: 'again', GITHUB_TOKEN: 'again' }, '/none', source, undefined)).toEqual({
    DATABASE_URL: undefined, NPM_TOKEN: undefined, GIVEN: '1',
    GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined,
    GH_TOKEN: 'perkos-agent-has-no-github-access', GH_CONFIG_DIR: '/none',
  })
  // For a terminal, which takes text only, a secret is made empty.
  expect(heldEnvironment<string>(undefined, '/none', source, '')).toMatchObject({ DATABASE_URL: '', NPM_TOKEN: '', GITHUB_TOKEN: '', GH_TOKEN: 'perkos-agent-has-no-github-access' })
  // What the engine gives under a name that looks like a secret is the engine's to give.
  expect(heldEnvironment<string | undefined>({ NPM_TOKEN: 'given-on-purpose' }, '/none', source, undefined)['NPM_TOKEN']).toBe('given-on-purpose')
})

it('is the service the engine really starts with, with an empty folder of its own for GitHub', async () => {
  const kernel = await DshKernel.start(dir)
  try {
    const none = join(dir, 'engine', 'no-github')
    expect(await shown(kernel.ctx.get('subprocess') as unknown as LocalSubprocessRuntime)).toBe(`none|none|none|perkos-agent-has-no-github-access|none|${none}|vi|none`)
    expect(readdirSync(none)).toEqual([])
  } finally { await kernel.dispose() }
}, 60_000)
