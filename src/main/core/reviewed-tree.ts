import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentEnvironment } from './agent-env'
import { git } from './git'
import { currentRunTemp, removeRunTemp } from './run-temp'

/** Capture all content, including untracked files, without changing the real index. */
export async function reviewedTree(folder: string): Promise<string> {
  const temporary = await mkdtemp(join(currentRunTemp()?.path ?? tmpdir(), 'perkos-review-index-'))
  try {
    const isolated = agentEnvironment()
    try {
      for (const key of Object.keys(isolated.env)) if (key.startsWith('GIT_')) delete isolated.env[key]
      const filters = await git(folder, ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'])
      const overrides = filters.stdout.split('\n').filter(Boolean).flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
      const run = async (args: string[]) => (await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...overrides, ...args], { cwd: folder, env: { ...isolated.env, GIT_INDEX_FILE: join(temporary, 'index') } })).stdout.trim()
      await run(['read-tree', 'HEAD'])
      await run(['add', '-A'])
      return await run(['write-tree'])
    } finally { isolated.dispose() }
  } finally { await removeRunTemp(temporary) }
}
