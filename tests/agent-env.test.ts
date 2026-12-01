import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agentEnvironment, holdsSecret, withheldFrom, withheldNote } from '../src/main/core/agent-env'
import { git } from '../src/main/core/git'
import { runShell } from '../src/main/core/shell'
import { cliLines } from '../src/main/core/cli'
import { CLAUDE_CODE, CODEX, GROK } from '../src/main/plugins/runtime-subscriptions/vendors'
import { runChecks } from '../src/main/core/proof'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'
import { disks, releaseWorkFolderTemp, useWorkFolderTemp } from '../src/main/core/run-temp'
import { WorkFolder } from '../src/main/core/work-folder'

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

it('knows a variable that holds a secret by its name', () => {
  for (const name of [
    'NPM_TOKEN', 'STRIPE_SECRET_KEY', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN', 'DB_PASSWORD', 'PGPASSWORD', 'MYSQL_PWD', 'SSHPASS', 'SMTP_PASS', 'PGPASSWD', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'HOMEBREW_GITHUB_API_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'SSH_KEY_PASSPHRASE', 'GPG_PASSPHRASE', 'JWT_SECRET', 'SECRET', 'TOKEN', 'npm_config__authtoken', 'MY_APIKEY', 'MY_ACCESSKEY', 'SERVICE_PRIVATEKEY', 'CLIENT_SECRETS', 'CLIENT_SECRET_ID', 'KEYS',
    // A token for GitHub under the names people give it, and other sign-ins that say so in their own words.
    'GH_PAT', 'GITHUB_PAT', 'CR_PAT', 'DOCKER_AUTH_CONFIG', 'npm_config__auth', 'REDISCLI_AUTH', 'COMPOSER_AUTH', 'BASIC_AUTH', 'MNEMONIC', 'SEED_PHRASE', 'SLACK_WEBHOOK_URL', 'SENTRY_DSN', 'SESSION_COOKIE', 'SERVICE_JWT', 'API_BEARER',
    'ANTHROPIC_CUSTOM_HEADERS', 'OTEL_EXPORTER_OTLP_HEADERS', 'FIREBASE_SERVICE_ACCOUNT', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'AZURE_STORAGE_CONNECTION_STRING', 'BW_SESSION', 'OP_SESSION_my', 'CSC_LINK', 'BUNDLE_GITHUB__COM', 'DB_PW',
    // Written with no separator.
    'DBPASS', 'SMTPPASS', 'NPMTOKEN', 'GITHUBTOKEN', 'APITOKEN', 'ACCESSTOKEN', 'CLIENTSECRET', 'JWTSECRET', 'SECRETKEY', 'MINIO_SECRETKEY', 'ORG_GRADLE_PROJECT_signingKey',
  ]) expect(holdsSecret(name, 'x'), name).toBe(true)
  // These are what they look like, and agents need them.
  for (const name of [
    'PATH', 'MANPATH', 'HOME', 'PWD', 'OLDPWD', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER', 'KEYBOARD_LAYOUT', 'TOKENIZERS_PARALLELISM', 'COMPASS_HOME', 'BYPASS_CACHE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'NO_COLOR', 'CI',
    'XDG_SESSION_ID', 'XDG_SESSION_TYPE', 'DESKTOP_SESSION', 'TERM_SESSION_ID', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'GIT_AUTHOR_NAME', 'AUTH0_DOMAIN', 'PATTERN', 'GPG_TTY', 'JAVA_HOME', 'NVM_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_PROFILE', 'AWS_REGION',
    // Where the ssh agent listens, and the program that asks for a password.
    'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_ASKPASS', 'SUDO_ASKPASS',
  ]) expect(holdsSecret(name, '/some/where'), name).toBe(false)
})

it('takes a limit written as a number for a setting, and not a password written as one', () => {
  for (const name of ['MAX_THINKING_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'MAX_MCP_OUTPUT_TOKENS', 'OPENAI_MAX_TOKENS', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS']) {
    expect(holdsSecret(name, '32000'), name).toBe(false)
    // The same name with something that is no number is taken for what its name says.
    expect(holdsSecret(name, 'not-a-number'), name).toBe(true)
  }
  expect(holdsSecret('DB_PASSWORD', '123456')).toBe(true)
  expect(holdsSecret('API_SECRET', '123456')).toBe(true)
  expect(holdsSecret('CARD_PIN_TOKEN', '1234')).toBe(true)
})

it('knows a secret by what the value is, under any name', () => {
  const made = (prefix: string, length: number): string => prefix + 'Ab3'.repeat(Math.ceil(length / 3)).slice(0, length)
  // An address with a user and a password, an empty user as Redis writes it, a slash in the password, any scheme.
  for (const value of [
    'postgres://cafe:two-tables@db.example.com:5432/menu', 'rediss://default:two-tables@cache.example.com', 'redis://:two-tables@cache.example.com:6379', 'POSTGRES://cafe:two-tables@db.example.com/menu',
    'mongodb+srv://cafe:two-tables@cluster.example.com/menu', 'amqp://cafe:two/tables@queue.example.com', 'jdbc:postgresql://cafe:two-tables@db.example.com/menu',
    // A second address in a list, or one in quotes.
    'https://pypi.org/simple https://cafe:two-tables@pkgs.example.com/simple', '"https://cafe:two-tables@pkgs.example.com"',
    // A token as the user alone, a password or a key in the query, the pairs of a connection string.
    `https://${made('', 40)}@git.example.com/cafe/site.git`, 'jdbc:mysql://db.example.com/menu?user=cafe&password=two-tables', 'https://api.example.com/v1/menu?api_key=two-tables',
    'DefaultEndpointsProtocol=https;AccountName=cafe;AccountKey=dHdvLXRhYmxlcw==;EndpointSuffix=core.windows.net', 'Server=db.example.com;Database=menu;User Id=cafe;Password=two-tables;',
    // A web address with a long made-up part in its path: the key of the service behind it.
    `https://rpc.example.com/v3/${made('', 32)}`, `https://hooks.example.com/services/T000/B000/${made('', 24)}?x=1`,
    // Text in the shape of a known kind of token, whatever the variable is called.
    made('ghp_', 36), made('github_pat_', 60), made('sk-', 40), 'AKIAIOSFODNN7EXAMPLE', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc',
  ]) expect(holdsSecret('SOMETHING_PLAIN', value), value).toBe(true)
  for (const value of [
    'postgres://db.example.com:5432/menu', 'http://proxy.example.com:8080', 'git@github.com:cafe/site.git', 'ssh://git@github.com/cafe/site.git', 'https://cafe@git.example.com/cafe/site.git',
    'https://example.com/docs/getting-started-with-the-menu-builder', 'https://registry.npmjs.org/', '/Users/cafe/projects/site', 'en_US.UTF-8', '', '1',
    'https://example.com/download/v24.22.1/node-v24.22.1.tar.gz', 'https://example.com/a?page=2&sort=name',
  ]) expect(holdsSecret('SOMETHING_PLAIN', value), value).toBe(false)
  expect(holdsSecret('EMPTY', undefined)).toBe(false)
})

it('lets the way to the network through, password and all', () => {
  // Without its proxy the program of a turn has no network at all.
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'npm_config_proxy', 'npm_config_https_proxy']) expect(holdsSecret(name, 'http://cafe:two-tables@proxy.example.com:8080'), name).toBe(false)
  // An address of packages with a password is not the way to the network: it is a sign-in.
  expect(holdsSecret('PIP_INDEX_URL', 'https://cafe:two-tables@pkgs.example.com/simple')).toBe(true)
  expect(holdsSecret('npm_config_registry', 'https://cafe:two-tables@pkgs.example.com/')).toBe(true)
})

it('withholds inherited Git config and repository overrides, with an exception for names in keep', () => {
  const git = {
    GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit'",
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Basic abc',
    GIT_CONFIG_KEY_EXTRA: 'custom.key', GIT_CONFIG_VALUE_EXTRA: 'custom-value',
    GIT_CONFIG: '/app/config', GIT_CONFIG_GLOBAL: '/app/global', GIT_CONFIG_SYSTEM: '/app/system', GIT_CONFIG_NOSYSTEM: '1',
    GIT_DIR: '/app/repo', GIT_WORK_TREE: '/app/worktree', GIT_INDEX_FILE: '/app/index', GIT_OBJECT_DIRECTORY: '/app/objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/app/alternate', GIT_COMMON_DIR: '/app/common', GIT_NAMESPACE: 'app-namespace',
  }
  const source = { ...git, PATH: '/usr/bin', GIT_AUTHOR_NAME: 'PerkOS' }
  const names = Object.keys(git).sort()
  const isolated = agentEnvironment(source)
  try {
    expect(isolated.withheld).toEqual(names)
    for (const name of names) expect(isolated.env, name).not.toHaveProperty(name)
    expect(isolated.env).toMatchObject({ PATH: '/usr/bin', GIT_AUTHOR_NAME: 'PerkOS' })
    expect(source).toMatchObject(git)
  } finally { isolated.dispose() }

  const kept = agentEnvironment(source, ['git_config_parameters'])
  try {
    expect(kept.env.GIT_CONFIG_PARAMETERS).toBe(git.GIT_CONFIG_PARAMETERS)
    expect(kept.withheld).toEqual(names.filter(name => name !== 'GIT_CONFIG_PARAMETERS'))
  } finally { kept.dispose() }

  const note = withheldNote(source)
  expect(note?.names).toEqual(names)
  expect(JSON.stringify(note)).not.toMatch(/safe\.bareRepository|Basic abc|\/app\/|app-namespace/)
})

it('says once what it keeps from them, by name, with how many, and never a value', async () => {
  expect(withheldNote({ PATH: '/usr/bin', HOME: '/home/cafe' })).toBeUndefined()
  const note = withheldNote({ PATH: '/usr/bin', NPM_TOKEN: 'npm-value', DATABASE_URL: 'postgres://cafe:two-tables@db.example.com/menu' })
  expect(note?.names).toEqual(['DATABASE_URL', 'NPM_TOKEN'])
  expect(note?.msg).toBe('Kept from project commands and agents: 2 inherited environment variables with credentials or Git settings. Subscription agents still receive their own sign-in variables.')
  expect(JSON.stringify(note)).not.toMatch(/npm-value|two-tables/)
  // More than the journal keeps of a list: the sentence has them all counted and says how many are named.
  const many = withheldNote(Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`SERVICE_${index}_TOKEN`, 'x'])))
  expect(many?.names).toHaveLength(100)
  expect(many?.msg).toContain('130 inherited environment variables')
  expect(many?.msg).toContain('The first 100 are named.')
  // What the journal's own cleaning leaves of it: the names, whole.
  const { redact } = await import('../src/main/core/log')
  expect(redact({ names: note?.names })).toEqual({ names: ['DATABASE_URL', 'NPM_TOKEN'] })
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
  // A name to keep is the same name however it is cased, as Windows reads names.
  expect(withheldFrom({ anthropic_api_key: 'x', Npm_Token: 'y' }, ['ANTHROPIC_API_KEY'])).toEqual(['Npm_Token'])
  expect(withheldFrom({ PATH: '/usr/bin' })).toEqual([])
})

it('names each vendor\'s own sign-in, and a cloud account only with its switch on', () => {
  const own = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE']
  expect(CLAUDE_CODE.signInEnv({})).toEqual(own)
  const aws = CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_BEDROCK: '1' }).slice(own.length)
  expect(aws).toEqual(expect.arrayContaining(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI']))
  expect(aws.every(name => name.startsWith('AWS_'))).toBe(true)
  expect(CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_VERTEX: 'true' }).slice(own.length)).toEqual(['GOOGLE_APPLICATION_CREDENTIALS'])
  expect(CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_FOUNDRY: '1' }).slice(own.length)).toEqual(['ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'AZURE_CLIENT_SECRET', 'AZURE_FEDERATED_TOKEN_FILE'])
  // A switch set to a word for off is off: the cloud account's keys are not the program's sign-in then.
  for (const off of ['0', 'false', 'FALSE', 'no', 'off', '', ' ']) expect(CLAUDE_CODE.signInEnv({ CLAUDE_CODE_USE_BEDROCK: off, CLAUDE_CODE_USE_VERTEX: off, CLAUDE_CODE_USE_FOUNDRY: off }), JSON.stringify(off)).toEqual(own)
  expect(CODEX.signInEnv({})).toEqual(['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'])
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

it('gives a turn what the turn itself is given before what the app happens to have under the same name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-turn-first-'))
  const program = join(dir, 'vendor-program')
  writeFileSync(program, `#!/bin/sh\nprintf '{"home":"%s","gh":"%s"}\\n' "$CLAUDE_CONFIG_DIR" "$GH_TOKEN"\n`, { mode: 0o755 })
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/the/app/was/started/with')
  try {
    const lines: unknown[] = []
    for await (const line of cliLines(program, [], { cwd: dir, signal: new AbortController().signal, env: { CLAUDE_CONFIG_DIR: '/the/agents/own/home', GH_TOKEN: 'a-token-the-caller-passed' } })) lines.push(line)
    // The home of the agents' own sign-in wins; GitHub's placeholder is never replaced, by anyone.
    expect(lines[0]).toEqual({ home: '/the/agents/own/home', gh: 'perkos-agent-has-no-github-access' })
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})

it('never hands a project command a GitHub token, also when its caller passes one, and runs git in a worktree without the app\'s secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-shell-gh-'))
  vi.stubEnv('NPM_TOKEN', 'npm-value')
  try {
    const shown = await runShell({ command: 'printf "%s|%s|%s" "$GH_TOKEN" "$CI" "${NPM_TOKEN:-none}"', cwd: dir, env: { GH_TOKEN: 'a-token-the-caller-passed', CI: '1' } })
    expect(shown.output).toBe('perkos-agent-has-no-github-access|1|none')
    // Git run for the host inside a folder an agent writes: an alias there is a command of the agent's.
    execFileSync('git', ['init', '-q', dir], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'config', 'alias.show-token', '!printf "%s" "${NPM_TOKEN:-none}"'], { stdio: 'pipe' })
    expect((await git(dir, ['show-token'])).stdout).toBe('none')
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})

it('lets project commands read a bare Git repository with Git settings in the app environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-shell-bare-'))
  const env = { GIT_CONFIG_GLOBAL: join(dir, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' }
  const parameters = "'safe.bareRepository=explicit'"
  try {
    writeFileSync(env.GIT_CONFIG_GLOBAL, '')
    expect(await runShell({ command: 'git init --bare --quiet remote.git', cwd: dir, env })).toMatchObject({ code: 0 })
    vi.stubEnv('GIT_CONFIG_PARAMETERS', parameters)
    const check = { command: 'git rev-parse --is-bare-repository', cwd: join(dir, 'remote.git'), env }
    const inherited = await runShell(check)
    expect(inherited.code, inherited.output).toBe(0)
    expect(inherited.output.trim()).toBe('true')

    const explicit = await runShell({ ...check, env: { ...env, GIT_CONFIG_PARAMETERS: parameters } })
    expect(explicit.code).not.toBe(0)
    expect(explicit.output).toContain('cannot use bare repository')
    expect(process.env.GIT_CONFIG_PARAMETERS).toBe(parameters)
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
})


it('starts builders, checks and git with TMPDIR, TMP and TEMP in the work folder, and keeps the inherited ones while it is unavailable', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-agent-temp-')))
  mkdirSync(join(root, 'data'))
  const chosen = join(root, 'work disk')
  mkdirSync(chosen)
  const storage = new WorkFolder(join(root, 'data'))
  storage.select(chosen)
  const program = join(root, 'vendor-program')
  writeFileSync(program, `#!/bin/sh\nprintf '{"tmpdir":"%s","tmp":"%s","temp":"%s","gh":"%s"}\\n' "$TMPDIR" "$TMP" "$TEMP" "$GH_CONFIG_DIR"\n`, { mode: 0o755 })
  const system = join(root, 'system')
  mkdirSync(system)
  vi.stubEnv('TMPDIR', system)
  // The chosen folder is on another disk than the system's temporary folder.
  vi.spyOn(disks, 'device').mockImplementation(path => path.startsWith(chosen) ? 2 : 1)
  useWorkFolderTemp(storage)
  const builder = async (): Promise<Record<string, string>> => {
    const lines: unknown[] = []
    for await (const line of cliLines(program, [], { cwd: root, signal: new AbortController().signal })) lines.push(line)
    return lines[0] as Record<string, string>
  }
  try {
    const temp = join(chosen, '.perkos-tmp')
    const seen = await builder()
    expect(seen).toMatchObject({ tmpdir: temp, tmp: temp, temp })
    expect(dirname(seen['gh']!)).toBe(temp)
    const check = await runShell({ command: 'printf %s "$TMPDIR"', cwd: root })
    expect(check.output).toBe(temp)
    const { env, dispose } = agentEnvironment()
    dispose()
    expect(env).toMatchObject({ TMPDIR: temp, TMP: temp, TEMP: temp })

    // The disk goes: the program keeps the temporary folder it inherited, and nothing is made where the disk was.
    renameSync(chosen, join(root, 'disconnected'))
    const unplugged = await builder()
    expect(unplugged['tmpdir']).toBe(system)
    expect(dirname(unplugged['gh']!)).toBe(system)
    expect(existsSync(chosen)).toBe(false)
  } finally {
    releaseWorkFolderTemp(storage)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})
