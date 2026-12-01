import { mkdtempSync } from 'node:fs'
import { currentRunTemp, removeRunTempSync } from './run-temp'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { looksSecret } from './knowledge/note'
import { projectEnvironment } from './project-env'

/**
 * A name that says the variable holds a secret.
 *
 * As a whole part of the name (NPM_TOKEN, STRIPE_SECRET_KEY, GH_PAT, DOCKER_AUTH_CONFIG, SENTRY_DSN): a word for
 * a key, a token, a secret, a credential, a sign-in, a seed or the headers a request signs in with. At the end
 * of a name written with no separator (DBPASS, NPMTOKEN, CLIENTSECRET, signingKey). Anywhere in it: a word for a
 * password, or one of the usual pairs written together (apikey, authToken, connectionString).
 */
const SECRET_NAME = new RegExp([
  '(^|_)(KEYS?|TOKENS?|SECRETS?|CREDENTIALS?|PASS|PAT|AUTH|MNEMONIC|SEED|COOKIES?|JWT|BEARER|DSN|WEBHOOKS?|HEADERS?)(_|$)',
  '(SECRET|TOKEN|PASS|KEY)$',
  'PASSWORD|PASSWD|PASSPHRASE|SSHPASS|_PWD$|_PW$',
  'AUTH_?TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|CONNECTION_?STRING|SERVICE_?ACCOUNT',
  // Sign-ins that tools keep under a name of their own: password managers, code signing, Ruby's bundler.
  '^(BW_SESSION|OP_SESSION_.*|CSC_LINK|BUNDLE_[A-Z0-9_]+__[A-Z0-9_]+)$',
].join('|'), 'i')

/**
 * Names that look like one of those and hold no secret: where the ssh agent listens, and the program that asks
 * for a password. `PWD` and `PATH` are not matched in the first place.
 */
const PLAIN_NAME = /^(SSH_AUTH_SOCK|[A-Z_]*ASKPASS)$/i

/** A limit or a time written as a number under a name that says tokens or key: a setting, not a secret. */
const NUMBER_SETTING = /(^|_)(TOKENS?|KEYS?|TTL(_MS)?)(_|$)/i

/**
 * Where the network is reached through. A proxy's address may carry its password, and without it the program
 * of a turn has no network at all: it goes through, which the person who set it expects of every program.
 */
const PROXY_NAME = /^((https?|all|ftp|no)_proxy|npm_config_(https?_)?proxy)$/i

/** Git settings that can carry app-specific config or redirect commands to another repository. */
const GIT_OVERRIDES = new Set([
  'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
])

/**
 * A value that carries a secret inside an address, whatever the variable is called: a user and a password
 * before the host (the user may be empty, as Redis writes it), a long token as the user, a password or a key
 * in the query, or the pairs a connection string is made of.
 */
const SECRET_ADDRESS = new RegExp([
  '[a-z][a-z0-9+.-]*://[^/\\s:@]*:[^\\s@]+@',
  '[a-z][a-z0-9+.-]*://[^/\\s:@]{20,}@',
  '[?&;](password|passwd|pwd|token|secret|api_?key|access_?key|sig|signature|auth)=[^&;\\s]',
  '(^|;)\\s*(AccountKey|SharedAccessKey|SharedAccessSignature|Password|Pwd)=[^;\\s]',
].join('|'), 'i')

/** A web address with a long made-up part in its path: the key of a service that takes it there. */
const KEY_IN_PATH = /^https?:\/\/[^\s?#]*\/(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}(\/|\?|#|$)/i

/**
 * Whether a variable of the app's environment holds a secret: by its name, or by what its value is (an address
 * that carries one, or text in the shape of a known kind of key or token, under any name).
 *
 * A list of what to remove can always miss a name nobody thought of. What an agent is meant to use reaches it by
 * reference, and a project that needs a variable will name it; until then this is the rule, and it errs on the
 * side of removing.
 * @param name - the variable.
 * @param value - what it holds.
 */
export function holdsSecret(name: string, value: string | undefined): boolean {
  if (PLAIN_NAME.test(name) || PROXY_NAME.test(name)) return false
  if (value !== undefined && /^\d{1,12}$/.test(value.trim()) && NUMBER_SETTING.test(name) && !/PASS|SECRET|PIN/i.test(name)) return false
  if (SECRET_NAME.test(name)) return true
  return value !== undefined && (SECRET_ADDRESS.test(value) || KEY_IN_PATH.test(value.trim()) || looksSecret(value))
}

/**
 * The variables of an environment that are kept from agent code, by name. Never their values.
 * @param source - the environment.
 * @param keep - names that go through all the same: a vendor program's own sign-in. Compared without regard to
 * case, as Windows reads names.
 */
export function withheldFrom(source: NodeJS.ProcessEnv = process.env, keep: readonly string[] = []): string[] {
  const kept = new Set(keep.map(name => name.toUpperCase()))
  return Object.keys(source).filter(name => {
    const upper = name.toUpperCase()
    return !kept.has(upper) && (GIT_OVERRIDES.has(upper) || /^GIT_CONFIG_(KEY|VALUE)_/.test(upper) || holdsSecret(name, source[name]))
  }).sort()
}

/**
 * What the app writes once at start: how many variables it keeps from project commands and from what agents run
 * (the turns of a subscription, and the programs the built-in engine starts), and their names. Names only, and
 * never a value.
 * @param source - the app's environment.
 * @returns the sentence and the names, or undefined when there is none.
 */
export function withheldNote(source: NodeJS.ProcessEnv = process.env): { msg: string; names: string[] } | undefined {
  const names = withheldFrom(source)
  if (names.length === 0) return undefined
  // The journal keeps the first hundred of a list.
  const shown = names.slice(0, 100)
  const more = names.length > shown.length ? ` The first ${shown.length} are named.` : ''
  return {
    msg: `Kept from project commands and agents: ${names.length} inherited environment variables with credentials or Git settings. Subscription agents still receive their own sign-in variables.${more}`,
    names: shown,
  }
}

/**
 * Environment isolation for agent code, including project checks and setup.
 *
 * Agent code gets the app's environment less its secrets: a key or a token the app happened to be started with
 * (from a terminal, a service file, an update that restarted it) is not the agent's to read. What an agent is
 * meant to use reaches it by reference: a local address with a key of its own for that turn, never the value.
 * GitHub is one of those: the person's token is removed and gh is pointed at an empty folder.
 * Inherited Git config and repository overrides are also removed so Git runs in the project's own context.
 *
 * It goes without the app's own build mode too (see `projectEnvironment`): an app that runs from its built files
 * must not make a project install or test itself as a production build.
 *
 * @param source - the environment to start from.
 * @param keep - names the caller explicitly preserves, such as a vendor program's own sign-in.
 * @returns the environment, the names that were kept from it, and a disposer for the temporary folder.
 */
export function agentEnvironment(source: NodeJS.ProcessEnv = process.env, keep: readonly string[] = []): { env: NodeJS.ProcessEnv; withheld: string[]; dispose(): void } {
  const env = projectEnvironment(source)
  const withheld = withheldFrom(source, keep)
  for (const name of withheld) delete env[name]
  // GitHub's are removed whatever was asked to be kept: an agent reaches GitHub through the host, never with a token.
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key]
  const temporary = currentRunTemp()
  const folder = mkdtempSync(join(temporary?.path ?? tmpdir(), 'perkos-agent-gh-'))
  if (temporary?.npmCache !== undefined) {
    env.npm_config_cache = temporary.npmCache
    env.NPM_CONFIG_CACHE = temporary.npmCache
  }
  env.GH_CONFIG_DIR = folder
  // gh falls back to macOS Keychain even with an empty config directory.
  // Only OS-level isolation stops direct security find-generic-password access.
  env.GH_TOKEN = 'perkos-agent-has-no-github-access'
  return { env, withheld, dispose: () => removeRunTempSync(folder) }
}
