import { cannotRunCommands } from '../../../shared/command-status'
import type { Bot } from '../../../shared/contract'

export function CommandStatus({ bot, map = false }: { bot: Bot; map?: boolean }) {
  if (!cannotRunCommands(bot)) return null
  return map
    ? <span className="netmap-doing">Cannot run commands</span>
    : <p className="agent-card-doing">Cannot run commands</p>
}
