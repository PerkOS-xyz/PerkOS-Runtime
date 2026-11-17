import { useCallback, useState } from 'react'

const BOARD_MAXIMIZED = 'perkos.projectBoard.maximized'

export function useBoardMaximized() {
  const [maximized, setMaximized] = useState(() => {
    try { return window.localStorage.getItem(BOARD_MAXIMIZED) === 'true' } catch { return false }
  })
  const rememberMaximized = useCallback((value: boolean): void => {
    setMaximized(value)
    try { window.localStorage.setItem(BOARD_MAXIMIZED, String(value)) } catch { /* The choice still holds while the app is open. */ }
  }, [])
  return [maximized, rememberMaximized] as const
}
