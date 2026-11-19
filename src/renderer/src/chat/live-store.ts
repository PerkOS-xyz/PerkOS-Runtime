import { createContext, useContext } from 'react'
import type { CoreEvent } from '../../../shared/contract'
import { KeyedStore, useEntry } from '../snapshots'
import type { LiveTurn } from './Conversation'

type TurnEvent = Extract<CoreEvent, { type: `turn/${string}` }>

function upsert<T extends { id: string }>(entries: T[] = [], entry: T): T[] {
  return entries.some(item => item.id === entry.id)
    ? entries.map(item => item.id === entry.id ? entry : item)
    : [...entries, entry]
}

export class LiveStore extends KeyedStore<LiveTurn> {
  /** Reports whether the event started or ended the running turn. */
  handle(event: TurnEvent): boolean {
    const { chatId, turnId } = event
    const turn = this.get(chatId)
    if (event.type === 'turn/start') {
      if (turn?.turnId === turnId) return false
      this.set(chatId, { turnId, source: event.source, botId: event.botId, text: '' })
      return true
    }
    if (turn?.turnId !== turnId) return false
    switch (event.type) {
      case 'turn/text':
        this.set(chatId, { ...turn, text: turn.text + event.delta })
        break
      case 'turn/status':
        this.set(chatId, { ...turn, status: event.text })
        break
      case 'turn/tool':
        this.set(chatId, { ...turn, tools: upsert(turn.tools, event.tool) })
        break
      case 'turn/approval':
        this.set(chatId, { ...turn, approvals: upsert(turn.approvals, event.approval) })
        break
      case 'turn/done':
      case 'turn/error':
        // A proposal is the completed answer. Other cards can arrive during a turn.
        if (event.type === 'turn/done' && event.message.card !== undefined && event.message.card.kind !== 'proposal') return false
        this.set(chatId, undefined)
        return true
    }
    return false
  }
}

export const LiveStoreContext = createContext<LiveStore | null>(null)

export function useLiveTurn(chatId: string | undefined): LiveTurn | undefined {
  const store = useContext(LiveStoreContext)
  if (store === null) throw new Error('Live chat requires a LiveStore')
  return useEntry(store, chatId)
}
