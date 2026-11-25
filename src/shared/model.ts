import type { Bot, RuntimeIdentity, RuntimeStatus } from './contract'

export function readRuntimeIdentity(value: unknown): RuntimeIdentity | undefined {
  if (typeof value !== 'object' || value === null || !('model' in value) || typeof value.model !== 'string') return undefined
  const identity = value as RuntimeIdentity
  if (identity.model !== 'default model') return identity
  return { model: '', ...(identity.cliVersion ? { cliVersion: identity.cliVersion } : {}) }
}

export function concreteModel(model: string | undefined, runtime?: string): string | undefined {
  const name = model?.trim()
  if (!name || /^(unknown|default model|default)$/i.test(name)) return undefined
  if (runtime === 'claude-code' && /^(sonnet|opus|haiku)(?:\[1m\])?$/.test(name)) return undefined
  return name
}

export function lastRunModel(bot?: Pick<Bot, 'runtime' | 'observedRuntime'>): string | undefined {
  const identity = bot?.observedRuntime
  if (identity?.modelSource === 'expected' || identity?.modelSource === 'default') return undefined
  return concreteModel(identity?.model, bot?.runtime)
}

export function taskModelLabel(agent: Bot | undefined, identity?: RuntimeIdentity): string | undefined {
  const model = concreteModel(identity?.model, agent?.runtime)
  if (model && identity?.modelSource !== 'expected' && identity?.modelSource !== 'default') return identityLabel(identity)
  if (agent?.model) return agent.model
  const expected = model ?? concreteModel(agent?.observedRuntime?.model, agent?.runtime)
  return expected ? `Default: ${expected}` : undefined
}

/** Group explicitly listed variants for statistics. */
export function modelFamily(name: string): string {
  return name === 'grok-4.7-build' ? 'grok-4.7' : name
}

export function identityLabel(identity?: RuntimeIdentity): string {
  const model = concreteModel(readRuntimeIdentity(identity)?.model)
  const name = identity?.modelSource === 'expected' && model ? `Default: ${model}`
    : model ?? (identity?.modelSource === 'default' ? 'Default model' : 'Unknown model')
  return `${name}${identity?.effort ? ` · ${identity.effort} effort` : identity?.effortUnavailable ? ' · Effort unavailable on this computer' : ''}${identity?.cliVersion ? ` · ${identity.cliVersion}` : ''}`
}
export function agentModel(bot?: Bot): string { return identityLabel(bot?.observedRuntime) }

export function usesAutomaticCodexEffort(bot: Pick<Bot, 'role' | 'runtime' | 'effort' | 'codexAutoEffort'>): boolean {
  return bot.runtime === 'codex' && bot.role.trim().toLowerCase() === 'builder'
    && (bot.codexAutoEffort ?? bot.effort === 'high')
}

export function modelEffortLevels(status: Pick<RuntimeStatus, 'defaultModel' | 'modelCatalog' | 'effortLevels'> | undefined, model: string): string[] | undefined {
  return status?.modelCatalog?.find(each => each.slug === (model || status.defaultModel))?.effortLevels ?? status?.effortLevels
}

/** Resolve requested effort only against the model's advertised levels. */
export function modelEffort(status: Pick<RuntimeStatus, 'defaultModel' | 'modelCatalog' | 'effortLevels'> | undefined, model: string, requested?: string): string | undefined {
  if (!requested) return undefined
  const levels = modelEffortLevels(status, model)
  if (!levels?.length) return undefined
  if (levels.includes(requested)) return requested
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const rank = order.indexOf(requested)
  if (rank < 0) return undefined
  return order.slice(0, rank + 1).reverse().find(level => levels.includes(level)) ?? levels[0]
}
