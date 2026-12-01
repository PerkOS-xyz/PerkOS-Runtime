import type { BuilderLimit } from '../../shared/contract'

export const BUILDER_MAX_LOAD_PER_CORE = 2

export function builderTargetLimit(setting: BuilderLimit, cores: number): number {
  return setting === 'auto' ? Math.max(1, Math.round(cores / 5)) : setting
}

export function builderCapacity(setting: BuilderLimit, cores: number, load: number, pressure = false): { limit: number; loadPerCore: number } {
  const processors = Math.max(1, cores)
  const loadPerCore = load / processors
  const limit = builderTargetLimit(setting, processors)
  return { limit: pressure || loadPerCore > BUILDER_MAX_LOAD_PER_CORE ? 0 : limit, loadPerCore }
}
