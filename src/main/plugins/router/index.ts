import type { Context } from '@deepseek-ai/cordis'
import { RouterHand } from './hand'
import { RouterLook } from './look'

export const name = 'router'
export const inject = ['nodes', 'brakes', 'work', 'bots', 'orgs', 'projects']

export function apply(ctx: Context): void {
  new RouterHand(ctx, status => new RouterLook(ctx, status))
}
