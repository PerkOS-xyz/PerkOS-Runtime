/**
 * How the person left a project's desk: which side panels are open, what the right one and the middle show, the
 * file picked, and how wide Sparky is. Kept per project in this window's storage, as a convenience: when storage
 * cannot be read the desk opens as it does the first time.
 */
import { useCallback, useEffect, useState } from 'react'

export interface DeskLayout {
  /** The left panel shows. */
  files: boolean
  /** Which conversation the right panel shows. */
  conversation: 'sparky' | 'chat'
  /** The right panel shows. */
  sparky: boolean
  /** What the middle shows when it is not the project's knowledge. */
  center: 'board' | 'editor'
  /** Sparky's width, in pixels. */
  width: number
  /** The file the editor shows. */
  picked?: string
}

/** How narrow and how wide Sparky's panel may be. */
export const SPARKY_WIDTH = { least: 300, default: 360, most: 480 } as const

/**
 * How a desk first opens: both side panels beside the board on a wide window. On a narrower one, a phone included,
 * they would open over the board, so they start folded there.
 */
export function firstLayout(): DeskLayout {
  let narrow = false
  try { narrow = window.matchMedia('(max-width: 1279px)').matches } catch { /* Opens as on a wide window. */ }
  return { files: !narrow, conversation: 'sparky', sparky: !narrow, center: 'board', width: SPARKY_WIDTH.default }
}

const keyOf = (projectId: string): string => `perkos.desk.${projectId}`

/** @returns the width kept inside the panel's bounds. */
export const clampWidth = (width: number): number => Math.round(Math.min(SPARKY_WIDTH.most, Math.max(SPARKY_WIDTH.least, Number.isFinite(width) ? width : SPARKY_WIDTH.default)))

/** @returns the layout kept for a project, each field checked, the first layout for anything missing. */
export function readDeskLayout(projectId: string): DeskLayout {
  const first = firstLayout()
  try {
    const saved = JSON.parse(window.localStorage.getItem(keyOf(projectId)) ?? 'null') as Partial<Record<keyof DeskLayout, unknown>> | null
    if (saved === null || typeof saved !== 'object') return first
    return {
      files: typeof saved.files === 'boolean' ? saved.files : first.files,
      conversation: saved.conversation === 'chat' ? 'chat' : 'sparky',
      sparky: typeof saved.sparky === 'boolean' ? saved.sparky : first.sparky,
      center: saved.center === 'editor' ? 'editor' : 'board',
      width: clampWidth(typeof saved.width === 'number' ? saved.width : SPARKY_WIDTH.default),
      ...(typeof saved.picked === 'string' && saved.picked.length < 1_000 ? { picked: saved.picked } : {}),
    }
  } catch {
    return first
  }
}

/** @returns the project's layout and a way to change part of it, which is kept at once. */
export function useDeskLayout(projectId: string): [DeskLayout, (patch: Partial<DeskLayout>) => void] {
  const [layout, setLayout] = useState(() => readDeskLayout(projectId))
  useEffect(() => setLayout(readDeskLayout(projectId)), [projectId])
  const change = useCallback((patch: Partial<DeskLayout>): void => {
    setLayout(current => {
      const next = { ...current, ...patch, ...(patch.width === undefined ? {} : { width: clampWidth(patch.width) }) }
      try { window.localStorage.setItem(keyOf(projectId), JSON.stringify(next)) } catch { /* Kept while the window is open. */ }
      return next
    })
  }, [projectId])
  return [layout, change]
}
