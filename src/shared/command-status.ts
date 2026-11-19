import type { Bot } from './contract'

export function cannotRunCommands(bot: Pick<Bot, 'commandDeniedUntil'> | undefined): boolean {
  return Object.keys(bot?.commandDeniedUntil ?? {}).length > 0
}
