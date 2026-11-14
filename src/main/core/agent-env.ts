import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * A name that says the variable holds a secret: one of these words as a whole part of the name (NPM_TOKEN,
 * STRIPE_SECRET_KEY), a word for a password anywhere in it (PGPASSWORD, MYSQL_PWD), or one of the usual pairs
 * written together (apikey, authToken). PWD by itself is the folder a program is in, and is not one.
 */
const SECRET_NAME = /(^|_)(KEYS?|TOKENS?|SECRETS?|CREDENTIALS?|PASS)(_|$)|PASSWORD|PASSWD|PASSPHRASE|SSHPASS|_PWD$|AUTH_?TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY/i

/** A value that is an address carrying a user and a password, as a database's often is. */
const SECRET_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i

/**
 * Whether a variable of the app's environment holds a secret, by its name or by the shape of its value.
 * @param name - the variable.
 * @param value - what it holds.
 */
export function holdsSecret(name: string, value: string | undefined): boolean {
  return SECRET_NAME.test(name) || (value !== undefined && SECRET_ADDRESS.test(value))
}

/**
 * The variables of an environment that are kept from agent code, by name. Never their values.
 * @param source - the environment.
 * @param keep - names that go through all the same: a vendor program's own sign-in.
 */
export function withheldFrom(source: NodeJS.ProcessEnv = process.env, keep: readonly string[] = []): string[] {
  return Object.keys(source).filter(name => !keep.includes(name) && holdsSecret(name, source[name])).sort()
}

/**
 * Environment isolation for agent code, including project checks and setup.
 *
 * Agent code gets the app's environment less its secrets: a key or a token the app happened to be started with
 * (from a terminal, a service file, an update that restarted it) is not the agent's to read. What an agent is
 * meant to use reaches it by reference: a local address with a key of its own for that turn, never the value.
 * GitHub is one of those: the person's token is removed and gh is pointed at an empty folder.
 *
 * @param source - the environment to start from.
 * @param keep - secret-looking names that go through all the same: a vendor program's own sign-in, which that
 * program needs and which is its to use.
 * @returns the environment, the names that were kept from it, and a disposer for the temporary folder.
 */
export function agentEnvironment(source: NodeJS.ProcessEnv = process.env, keep: readonly string[] = []): { env: NodeJS.ProcessEnv; withheld: string[]; dispose(): void } {
  const env = { ...source }
  const withheld = withheldFrom(source, keep)
  for (const name of withheld) delete env[name]
  // GitHub's are removed whatever was asked to be kept: an agent reaches GitHub through the host, never with a token.
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key]
  const folder = mkdtempSync(join(tmpdir(), 'perkos-agent-gh-'))
  env.GH_CONFIG_DIR = folder
  // gh falls back to macOS Keychain even with an empty config directory.
  // Only OS-level isolation stops direct security find-generic-password access.
  env.GH_TOKEN = 'perkos-agent-has-no-github-access'
  return { env, withheld, dispose: () => rmSync(folder, { recursive: true, force: true }) }
}
