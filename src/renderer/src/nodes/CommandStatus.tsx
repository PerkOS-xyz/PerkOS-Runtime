import { agentAccessBlock } from '../../../shared/agent-access'
import { CheckAccess } from '../agents/CheckAccess'
import { cannotRunCommands } from '../../../shared/command-status'
import type { Bot } from '../../../shared/contract'

export function CommandStatus({ bot, map = false, retry }: { bot: Bot; map?: boolean; retry?: { computerId: string | undefined; disabled: boolean } }) {
  if (!cannotRunCommands(bot)) return null
  const blocked = agentAccessBlock(bot.accessCheck)
  const reason = blocked ?? 'Cannot run commands'
  if (map) return <span className="netmap-doing">{reason}</span>
  return <>
    <p className="agent-card-doing">{reason}</p>
    {blocked && retry && <CheckAccess bot={bot} computerId={retry.computerId} disabled={retry.disabled} card />}
  </>
}
