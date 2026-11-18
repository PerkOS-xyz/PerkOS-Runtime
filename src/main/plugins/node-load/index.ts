import type { Context } from '@deepseek-ai/cordis'
import { NodeLoadSampler, type SamplerOptions } from './sampler'

export type { AppLoad, ElectronMetrics } from './sampler'

export const name = 'node-load'
export const inject = ['nodes']

export function apply(ctx: Context, options: SamplerOptions = { appLoad: undefined }): void {
  new NodeLoadSampler(ctx, options)
}
