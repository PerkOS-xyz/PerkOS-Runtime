import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Environment isolation for agent code, including project checks and setup. */
export function agentEnvironment(source: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; dispose(): void } {
  const env = { ...source }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key]
  const folder = mkdtempSync(join(tmpdir(), 'perkos-agent-gh-'))
  env.GH_CONFIG_DIR = folder
  // gh falls back to macOS Keychain even with an empty config directory.
  // Only OS-level isolation stops direct security find-generic-password access.
  env.GH_TOKEN = 'perkos-agent-has-no-github-access'
  return { env, dispose: () => rmSync(folder, { recursive: true, force: true }) }
}
