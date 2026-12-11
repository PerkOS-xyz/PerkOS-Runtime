import { accessCheckForProject, agentAccessBlock } from './agent-access'
import type { Bot } from './contract'

export const COMMAND_REFUSAL_MS = 5 * 60_000

export function buildAccessNotice(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined, projectId?: string): string | undefined {
  // Saved values are refusal times, including those from before the cooldown was introduced.
  const refusals = bot?.commandDeniedUntil ?? {}
  const now = Date.now()
  const active = (at: number | undefined) => at !== undefined && at + COMMAND_REFUSAL_MS > now
  const check = projectId === undefined ? bot?.accessCheck : accessCheckForProject(bot?.accessCheck, projectId)
  return agentAccessBlock(check)
    ?? ((projectId === undefined ? Object.values(refusals).some(active) : Object.hasOwn(refusals, projectId) && active(refusals[projectId]))
      ? 'Permission to run commands was denied.' : undefined)
}

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil' | 'accessCheck'> | undefined, projectId?: string): boolean {
  return buildAccessNotice(bot, projectId) !== undefined
}
