/**
 * The services a project board needs in a test: this computer's identity and
 * the shared change log. Plug it before `Projects`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Db } from '../src/main/core/db'
import { fileBox } from '../src/main/core/file-box'
import { Nodes } from '../src/main/core/nodes'
import { Oplog } from '../src/main/core/oplog'
import { Secrets } from '../src/main/core/secrets'

export async function sharedData(ctx: Context, dataDir: string): Promise<void> {
  if (ctx.get('secrets') === undefined) await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  if (ctx.get('nodes') === undefined) await ctx.plugin(Nodes, { dataDir })
  await ctx.plugin(Db, { dataDir })
  await ctx.plugin(Oplog)
}
