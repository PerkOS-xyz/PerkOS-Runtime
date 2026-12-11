import type { Context } from '@deepseek-ai/cordis'
import { RouterHand } from './hand'
import { RouterLook } from './look'

export const name = 'router'
export const inject = ['nodes', 'brakes', 'work', 'bots', 'orgs', 'projects', 'oplog']

export function apply(ctx: Context, { dataDir }: { dataDir: string }): void {
  new RouterHand(ctx, dataDir, status => new RouterLook(ctx, status, dataDir))
}
