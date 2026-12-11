import type { Context } from '@deepseek-ai/cordis'
import type { Bot } from '../../../shared/contract'
import type {} from '../../core/usage'

export function requireDeskHandoffQuota(ctx: Context, recipient: Bot, proposed?: number): void {
  const limit = recipient.dailyTokens
  if (limit === undefined || limit <= 0) return
  const usage = ctx.get('usage')
  if (usage === undefined) throw new Error('Could not check the recipient’s daily token limit.')
  const left = limit - usage.today(recipient.id)
  if (left <= 0 || proposed !== undefined && proposed > left) {
    throw new Error('The recipient has too few tokens remaining today for this handoff.')
  }
}
