import type { Context } from '@deepseek-ai/cordis'
import { NodeLoadSampler, type AppLoad } from './sampler'

export type { AppLoad } from './sampler'

export const name = 'node-load'
export const inject = ['nodes']

export function apply(ctx: Context, options: { appLoad: (() => AppLoad) | undefined } = { appLoad: undefined }): void {
  new NodeLoadSampler(ctx, options)
}
