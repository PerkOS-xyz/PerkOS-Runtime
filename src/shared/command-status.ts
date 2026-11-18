import type { Bot } from './contract'

export const COMMAND_RETRY_MS = 60 * 60 * 1000

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil'> | undefined, projectId?: string, now = Date.now()): boolean {
  if (projectId !== undefined) return (bot?.commandDeniedUntil?.[projectId] ?? 0) > now
  return Object.values(bot?.commandDeniedUntil ?? {}).some(until => until > now)
}
