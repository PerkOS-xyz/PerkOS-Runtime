import type { Bot, RuntimeIdentity } from './contract'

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
  return `${readRuntimeIdentity(identity)?.model || 'Unknown model'}${identity?.cliVersion ? ` · ${identity.cliVersion}` : ''}`
}
export function agentModel(bot?: Bot): string { return identityLabel(bot?.observedRuntime) }
