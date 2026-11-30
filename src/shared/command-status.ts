import { agentAccessBlock } from './agent-access'
import type { Bot } from './contract'

export const COMMAND_DENIAL_MS = 5 * 60_000
export const COMMAND_DENIED_NOTICE = 'Permission to run commands was denied.'

export function commandDenialExpiresAt(recordedAt: number): number {
  return recordedAt + COMMAND_DENIAL_MS
}

export function buildAccessNotice(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined, projectId?: string, now = Date.now()): string | undefined {
  const denials = bot?.commandDeniedUntil ?? {}
  const active = projectId === undefined ? Object.values(denials).some(at => commandDenialExpiresAt(at) > now)
    : Object.hasOwn(denials, projectId) && commandDenialExpiresAt(denials[projectId]!) > now
  return agentAccessBlock(bot?.accessCheck)
    ?? (active ? COMMAND_DENIED_NOTICE : undefined)
}

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined, projectId?: string): boolean {
  return buildAccessNotice(bot, projectId) !== undefined
}
