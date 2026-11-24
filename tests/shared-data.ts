/**
 * The services a project board needs in a test: this computer's identity and
 * the shared change log. Plug it before `Projects`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Project } from '../src/shared/contract'
import type { Context } from '@deepseek-ai/cordis'
import { Db } from '../src/main/core/db'
import { fileBox } from '../src/main/core/file-box'
import { Nodes } from '../src/main/core/nodes'
import { Oplog } from '../src/main/core/oplog'
import { Secrets } from '../src/main/core/secrets'

/** A usable checkout and a local origin so build tests need no network. */
export function testCheckout(dir: string, folder = join(dir, 'project-checkout'), origin = folder): string {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  if (!existsSync(folder)) mkdirSync(folder)
  if (!existsSync(join(folder, '.git'))) {
    run(folder, 'init', '-q', '-b', 'main')
    run(folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Initial')
  }
  // A local self-remote provides origin/main and keeps each fixture independent.
  run(folder, 'config', 'remote.origin.url', origin)
  run(folder, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
  return folder
}

export function projectWithCheckout(ctx: Context, dir: string, draft: Parameters<Context['projects']['create']>[0]): Project {
  const project = ctx.projects.create(draft)
  return ctx.projects.setFolder(project.id, testCheckout(dir))
}

export async function sharedData(ctx: Context, dataDir: string): Promise<void> {
  if (ctx.get('secrets') === undefined) await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  if (ctx.get('nodes') === undefined) await ctx.plugin(Nodes, { dataDir })
  await ctx.plugin(Db, { dataDir })
  await ctx.plugin(Oplog)
}
