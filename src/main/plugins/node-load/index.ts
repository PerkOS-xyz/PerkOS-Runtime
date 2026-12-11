import type { Context } from '@deepseek-ai/cordis'
import { NodeLoadSampler, type SamplerOptions } from './sampler'

export type { AppLoad, ElectronMetrics, RuntimeWindowState } from './sampler'

export const name = 'node-load'
export const inject = ['nodes']

export async function apply(ctx: Context, options: SamplerOptions = { appLoad: undefined }): Promise<void> {
  const sampler = new NodeLoadSampler(ctx, options)
  await sampler.diskReady
}
