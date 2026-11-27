import { agentAccessBlock } from './agent-access'
import type { Bot } from './contract'

export function buildAccessNotice(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined): string | undefined {
  return agentAccessBlock(bot?.accessCheck)
    ?? (Object.keys(bot?.commandDeniedUntil ?? {}).length > 0 ? 'Permission to run commands was denied.' : undefined)
}

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined): boolean {
  return buildAccessNotice(bot) !== undefined
}
