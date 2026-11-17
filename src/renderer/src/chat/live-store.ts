import type { CoreEvent } from '../../../shared/contract'
import { KeyedStore, useEntry } from '../snapshots'
import type { LiveTurn } from './Conversation'

type LiveAnswer = LiveTurn & { botId: string }
type TurnEvent = Extract<CoreEvent, { type: `turn/${string}` }>

function upsert<T extends { id: string }>(items: readonly T[], item: T): T[] {
  return items.some(previous => previous.id === item.id)
    ? items.map(previous => previous.id === item.id ? item : previous)
    : [...items, item]
}

export class LiveStore extends KeyedStore<LiveAnswer> {
  handle(event: TurnEvent): void {
    const { chatId } = event
    if (event.type === 'turn/start') {
      this.set(chatId, { botId: event.botId, turnId: event.turnId, source: event.source, text: '' })
      return
    }
    const turn = this.get(chatId)
    if (turn === undefined || turn.turnId !== event.turnId) return
    switch (event.type) {
      case 'turn/text': this.set(chatId, { ...turn, text: turn.text + event.delta }); break
      case 'turn/status': this.set(chatId, { ...turn, status: event.text }); break
      case 'turn/tool': this.set(chatId, { ...turn, tools: upsert(turn.tools ?? [], event.tool) }); break
      case 'turn/approval': this.set(chatId, { ...turn, approvals: upsert(turn.approvals ?? [], event.approval) }); break
      case 'turn/done':
      case 'turn/error': this.set(chatId, undefined); break
    }
  }
}
export const liveStore = new LiveStore()
export const useLiveTurn = (chatId: string | undefined): LiveTurn | undefined => useEntry(liveStore, chatId)
