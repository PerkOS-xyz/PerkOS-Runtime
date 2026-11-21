/**
 * The window's side of the projects' Sparky chats: one project's conversation as it grows, and how many of
 * Sparky's messages each project has that the person did not read yet.
 */
import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from 'react'
import type { ChatMessage, CoreEvent } from '../../../shared/contract'
import { sparkyChatId, sparkyChatProject } from '../../../shared/chats'

/** How long the counts wait for more messages before they are read again. */
const SETTLE_MS = 300

/** @returns each project's unread count, and how to say the person read one. */
export function useSparkyUnread(enabled = true): { unread: Record<string, number>; markRead: (projectId: string) => void } {
  const [unread, setUnread] = useState<Record<string, number>>({})
  useEffect(() => {
    if (!enabled) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      // A core that cannot count yet (an older one, at the far end of a link) leaves the counts at none.
      timer = setTimeout(() => void Promise.resolve().then(() => window.perkos.projects.sparky.unread()).then(next => { if (alive) setUnread(next) }, () => undefined), SETTLE_MS)
    }
    load()
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'turn/done' && sparkyChatProject(event.chatId) !== undefined) load()
    })
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
      off()
    }
  }, [enabled])
  const markRead = useCallback((projectId: string): void => {
    setUnread(current => {
      if (current[projectId] === undefined) return current
      const { [projectId]: _read, ...rest } = current
      return rest
    })
    void Promise.resolve().then(() => window.perkos.projects.sparky.read(projectId)).catch(() => undefined)
  }, [])
  return { unread, markRead }
}

/** @returns the project's Sparky conversation, kept as messages arrive, and a way to change it at once. */
export function useSparkyThread(projectId: string): [ChatMessage[], Dispatch<SetStateAction<ChatMessage[]>>] {
  const [history, setHistory] = useState<ChatMessage[]>([])
  useEffect(() => {
    setHistory([])
    let alive = true
    window.perkos.projects.sparky.history(projectId).then(messages => {
      if (!alive) return
      const loadedIds = new Set(messages.flatMap(message => message.id === undefined ? [] : [message.id]))
      setHistory(current => [...messages, ...current.filter(message => message.id === undefined
        ? !messages.some(saved => saved.role === message.role && saved.at === message.at && saved.content === message.content)
        : !loadedIds.has(message.id))])
    }, () => undefined)
    const chatId = sparkyChatId(projectId)
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if ((event.type !== 'turn/done' && event.type !== 'turn/message') || event.chatId !== chatId) return
      const message = event.message
      setHistory(current => (message.id !== undefined && current.some(each => each.id === message.id) ? current : [...current, message]))
    })
    return () => {
      alive = false
      off()
    }
  }, [projectId])
  return [history, setHistory]
}
