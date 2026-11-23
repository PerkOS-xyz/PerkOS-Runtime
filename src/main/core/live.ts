/**
 * The `live` service: the turns running now, built from the same turn events
 * the window draws, so a window that reloads or a device that reconnects
 * picks a turn up mid-answer, with its tools and any approval still waiting.
 */
import { isSparkyAnswer } from '../../shared/sparky-status'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { CoreEvent, LiveTurnView } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Context {
    live: LiveTurns
  }
}

export class LiveTurns extends Service {
  private readonly turns = new Map<string, LiveTurnView>()

  constructor(ctx: Context) {
    super(ctx, 'live')
    ctx.on('turn/event', event => this.apply(event))
  }

  /** @returns the turns running now, one per conversation. */
  list(): LiveTurnView[] {
    return [...this.turns.values()]
  }

  private apply(event: CoreEvent): void {
    if (!event.type.startsWith('turn/') || !('chatId' in event)) return
    const current = this.turns.get(event.chatId)
    const same = current !== undefined && current.turnId === event.turnId
    switch (event.type) {
      case 'turn/start':
        this.turns.set(event.chatId, { chatId: event.chatId, botId: event.botId, turnId: event.turnId, source: event.source, text: '', tools: [], approvals: [] })
        return
      case 'turn/text':
        if (same) current.text += event.delta
        return
      case 'turn/status':
        if (same) current.status = event.text
        return
      case 'turn/tool':
        if (same) current.tools = upsert(current.tools, event.tool)
        return
      case 'turn/approval':
        if (same) {
          const { approval } = event
          const askedAt = current.approvals.find(item => item.id === approval.id)?.askedAt
            ?? (approval.state === 'asking' ? Date.now() : undefined)
          current.approvals = upsert(current.approvals, askedAt === undefined ? approval : { ...approval, askedAt })
        }
        return
      case 'turn/done':
      case 'turn/error':
        if (event.type === 'turn/done' && !isSparkyAnswer(event.message.card)) return
        if (same) this.turns.delete(event.chatId)
        return
    }
  }
}

function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(each => each.id === item.id) ? items.map(each => (each.id === item.id ? item : each)) : [...items, item]
}
