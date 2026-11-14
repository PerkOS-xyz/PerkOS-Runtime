import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agentEnvironment, holdsSecret, withheldFrom } from '../src/main/core/agent-env'
import { cliLines } from '../src/main/core/cli'
import { CLAUDE_CODE, CODEX, GROK } from '../src/main/plugins/runtime-subscriptions/vendors'
import { runChecks } from '../src/main/core/proof'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'

it('scrubs credentials from edited project checks and setup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-check-env-'))
  vi.stubEnv('GH_TOKEN', 'host-token')
  vi.stubEnv('GITHUB_TOKEN', 'host-token')
  const command = `node -e "process.exit(process.env.GH_TOKEN === 'perkos-agent-has-no-github-access' && !process.env.GITHUB_TOKEN && process.env.GH_CONFIG_DIR ? 0 : 1)"`
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: command } }))
    expect((await runChecks({ folder: dir, full: false }))[0]?.status).toBe('passed')
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ setup: command }))
    await runWorktreeSetup({ projectRoot: dir, worktreePath: dir, allow: () => true })
    expect(process.env.GH_TOKEN).toBe('host-token')
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})

it('knows a variable that holds a secret by its name, or by an address with a password in it', () => {
  for (const name of [
    'NPM_TOKEN', 'STRIPE_SECRET_KEY', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN', 'DB_PASSWORD', 'PGPASSWORD', 'MYSQL_PWD', 'SSHPASS', 'SMTP_PASS', 'PGPASSWD', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'HOMEBREW_GITHUB_API_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'SSH_KEY_PASSPHRASE', 'JWT_SECRET', 'SECRET', 'TOKEN', 'npm_config__authtoken', 'MY_APIKEY', 'SERVICE_PRIVATEKEY', 'CLIENT_SECRETS', 'KEYS',
  ]) expect(holdsSecret(name, 'x'), name).toBe(true)
  // The word has to be a whole part of the name: these are what they look like, and agents need them.
  for (const name of ['PATH', 'HOME', 'PWD', 'OLDPWD', 'COMPASS_HOME', 'BYPASS_CACHE', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER', 'KEYBOARD_LAYOUT', 'MONKEY', 'TOKENIZERS_PARALLELISM', 'SSH_AUTH_SOCK', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTPS_PROXY', 'NO_COLOR', 'CI', 'PERKOS_APPROVAL_MCP_BEARER']) {
    expect(holdsSecret(name, '/some/where'), name).toBe(false)
  }
  // A plain name that carries a user and a password in an address.
  expect(holdsSecret('DATABASE_URL', 'postgres://cafe:two-tables@db.example.com:5432/menu')).toBe(true)
  expect(holdsSecret('REDIS_URL', 'rediss://default:two-tables@cache.example.com')).toBe(true)
  expect(holdsSecret('DATABASE_URL', 'postgres://db.example.com:5432/menu')).toBe(false)
  expect(holdsSecret('HTTPS_PROXY', 'http://proxy.example.com:8080')).toBe(false)
  expect(holdsSecret('REPO', 'git@github.com:cafe/site.git')).toBe(false)
  expect(holdsSecret('EMPTY', undefined)).toBe(false)
})

it('keeps the secrets of the app\'s environment from agent code, says which by name, and leaves the rest as it was', () => {
  const source = { PATH: '/usr/bin', HOME: '/home/cafe', NPM_TOKEN: 'npm-value', STRIPE_SECRET_KEY: 'stripe-value', DATABASE_URL: 'postgres://cafe:two-tables@db.example.com/menu', ANTHROPIC_API_KEY: 'anthropic-value', GITHUB_TOKEN: 'github-value', EDITOR: 'vi' }
  const isolated = agentEnvironment(source)
  try {
    expect(isolated.withheld).toEqual(['ANTHROPIC_API_KEY', 'DATABASE_URL', 'GITHUB_TOKEN', 'NPM_TOKEN', 'STRIPE_SECRET_KEY'])
    expect(isolated.env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/cafe', EDITOR: 'vi', GH_TOKEN: 'perkos-agent-has-no-github-access' })
    for (const name of isolated.withheld) expect(isolated.env[name], name).toBeUndefined()
    // No value of a secret is anywhere in what the agent gets.
    expect(JSON.stringify(isolated.env)).not.toMatch(/npm-value|stripe-value|two-tables|anthropic-value|github-value/)
    // The environment it started from is not changed.
    expect(source.NPM_TOKEN).toBe('npm-value')
  } finally { isolated.dispose() }

  // A vendor program keeps its own sign-in, and only that. GitHub's never goes through, whatever is asked.
  const kept = agentEnvironment(source, ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN'])
  try {
    expect(kept.env['ANTHROPIC_API_KEY']).toBe('anthropic-value')
    expect(kept.env['NPM_TOKEN']).toBeUndefined()
    expect(kept.env['GITHUB_TOKEN']).toBeUndefined()
    expect(kept.env['GH_TOKEN']).toBe('perkos-agent-has-no-github-access')
  } finally { kept.dispose() }
  expect(withheldFrom(source, ['ANTHROPIC_API_KEY'])).toEqual(['DATABASE_URL', 'GITHUB_TOKEN', 'NPM_TOKEN', 'STRIPE_SECRET_KEY'])
  expect(withheldFrom({ PATH: '/usr/bin' })).toEqual([])
})

it('names each vendor\'s own sign-in, and a cloud account only with its switch', () => {
  expect(CLAUDE_CODE.signInEnv({})).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  expect(CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_BEDROCK: '1' })).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'])
  expect(CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_VERTEX: '1' })).toContain('GOOGLE_APPLICATION_CREDENTIALS')
  expect(CODEX.signInEnv({})).toEqual(['OPENAI_API_KEY', 'CODEX_API_KEY'])
  expect(GROK.signInEnv({})).toEqual(['XAI_API_KEY'])
})

it('starts a turn\'s program without the app\'s secrets, with its own sign-in and with what the turn itself gives it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-turn-env-'))
  const program = join(dir, 'vendor-program')
  writeFileSync(program, `#!/bin/sh\nprintf '{"npm":"%s","aws":"%s","own":"%s","other":"%s","turn":"%s","db":"%s","gh":"%s","path":"%s"}\\n' "$NPM_TOKEN" "$AWS_SECRET_ACCESS_KEY" "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY" "$PERKOS_APPROVAL_MCP_BEARER" "$DATABASE_URL" "$GH_TOKEN" "\${PATH:+set}"\n`, { mode: 0o755 })
  vi.stubEnv('NPM_TOKEN', 'npm-value')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-value')
  vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-value')
  vi.stubEnv('OPENAI_API_KEY', 'openai-value')
  vi.stubEnv('DATABASE_URL', 'postgres://cafe:two-tables@db.example.com/menu')
  vi.stubEnv('GH_TOKEN', 'host-token')
  const run = async (keep?: readonly string[]): Promise<unknown> => {
    const lines: unknown[] = []
    for await (const line of cliLines(program, [], { cwd: dir, signal: new AbortController().signal, env: { PERKOS_APPROVAL_MCP_BEARER: 'key-of-this-turn' }, ...(keep === undefined ? {} : { keep }) })) lines.push(line)
    return lines[0]
  }
  try {
    // As a Claude Code turn runs: its own key stays, another vendor's and every other secret do not.
    expect(await run(CLAUDE_CODE.signInEnv(process.env))).toEqual({ npm: '', aws: '', own: 'anthropic-value', other: '', turn: 'key-of-this-turn', db: '', gh: 'perkos-agent-has-no-github-access', path: 'set' })
    // With nothing named, nothing that looks like a secret goes through.
    expect(await run()).toEqual({ npm: '', aws: '', own: '', other: '', turn: 'key-of-this-turn', db: '', gh: 'perkos-agent-has-no-github-access', path: 'set' })
    // With the switch for the cloud account, that account's keys are the program's sign-in too.
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1')
    expect(await run(CLAUDE_CODE.signInEnv(process.env))).toMatchObject({ aws: 'aws-value', npm: '', other: '' })
    // The app's own environment is as it was.
    expect(process.env['NPM_TOKEN']).toBe('npm-value')
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})

it('runs a project\'s checks and setup without the app\'s secrets, and with what the app gives them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-check-secrets-'))
  vi.stubEnv('NPM_TOKEN', 'npm-value')
  vi.stubEnv('STRIPE_SECRET_KEY', 'stripe-value')
  vi.stubEnv('DATABASE_URL', 'postgres://cafe:two-tables@db.example.com/menu')
  const check = `node -e "process.exit(!process.env.NPM_TOKEN && !process.env.STRIPE_SECRET_KEY && !process.env.DATABASE_URL && process.env.CI === '1' && process.env.PATH ? 0 : 1)"`
  const setup = `node -e "process.exit(!process.env.NPM_TOKEN && !process.env.STRIPE_SECRET_KEY && process.env.PERKOS_WORKTREE_PATH && process.env.PERKOS_PROJECT_ROOT ? 0 : 1)"`
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: check } }))
    expect((await runChecks({ folder: dir, full: false }))[0]?.status).toBe('passed')
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ setup }))
    expect(await runWorktreeSetup({ projectRoot: dir, worktreePath: dir, allow: () => true })).toBe('done')
    expect(process.env['NPM_TOKEN']).toBe('npm-value')
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})

