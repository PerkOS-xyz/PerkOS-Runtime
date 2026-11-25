import { agentAccessBlock } from './agent-access'
import type { Bot } from './contract'

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined): boolean {
  return agentAccessBlock(bot?.accessCheck) !== undefined || Object.keys(bot?.commandDeniedUntil ?? {}).length > 0
}
