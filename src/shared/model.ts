import type { Bot, RuntimeIdentity } from './contract'

export function identityLabel(identity?: RuntimeIdentity): string {
  return `${identity?.model || 'default model'}${identity?.cliVersion ? ` · ${identity.cliVersion}` : ''}`
}
export function agentModel(bot?: Bot): string { return identityLabel(bot?.observedRuntime) }
