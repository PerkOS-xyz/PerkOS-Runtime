let projectId: string | undefined
const listeners = new Set<() => void>()

export function readBoardOnScreen(): string | undefined {
  return projectId
}

export function subscribeBoardOnScreen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setBoardOnScreen(id: string | undefined): void {
  if (id === projectId) return
  projectId = id
  for (const listener of listeners) listener()
}
