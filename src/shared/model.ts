import type { Bot, RuntimeIdentity, RuntimeStatus } from './contract'

export function readRuntimeIdentity(value: unknown): RuntimeIdentity | undefined {
  if (typeof value !== 'object' || value === null || !('model' in value) || typeof value.model !== 'string') return undefined
  const identity = value as RuntimeIdentity
  if (identity.model !== 'default model') return identity
  return { model: '', ...(identity.cliVersion ? { cliVersion: identity.cliVersion } : {}) }
}

/** Group explicitly listed variants for statistics. */
export function modelFamily(name: string): string {
  return name === 'grok-4.7-build' ? 'grok-4.7' : name
}

export function identityLabel(identity?: RuntimeIdentity): string {
  return `${readRuntimeIdentity(identity)?.model || 'Unknown model'}${identity?.effort ? ` · ${identity.effort} effort` : identity?.effortUnavailable ? ' · Effort unavailable on this computer' : ''}${identity?.cliVersion ? ` · ${identity.cliVersion}` : ''}`
}
export function agentModel(bot?: Bot): string { return identityLabel(bot?.observedRuntime) }

/** Resolve requested effort only against the model's advertised levels. */
export function modelEffort(status: Pick<RuntimeStatus, 'defaultModel' | 'modelCatalog' | 'effortLevels'> | undefined, model: string, requested?: string): string | undefined {
  if (!requested) return undefined
  const levels = status?.modelCatalog?.find(each => each.slug === (model || status.defaultModel))?.effortLevels ?? status?.effortLevels
  if (!levels?.length) return undefined
  if (levels.includes(requested)) return requested
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const rank = order.indexOf(requested)
  if (rank < 0) return undefined
  return order.slice(0, rank + 1).reverse().find(level => levels.includes(level)) ?? levels[0]
}
