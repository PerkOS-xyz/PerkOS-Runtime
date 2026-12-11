export interface DesktopVisibility {
  windowVisible?: () => Promise<boolean>
  onWindowVisible?: (listener: (visible: boolean) => void) => () => void
}

/** Follow the current desktop window, with document visibility for a browser. */
export function watchWindowVisibility(win: Window & { runtimeLifecycle?: DesktopVisibility }, changed: (visible: boolean) => void): () => void {
  const doc = win.document
  const desktop = win.runtimeLifecycle
  let native: boolean | undefined = desktop?.windowVisible === undefined ? true : undefined
  let latest: boolean | undefined
  let active = true
  let receivedEvent = false
  const update = (): void => {
    const documentVisible = !doc.hidden && doc.visibilityState === 'visible'
    if (documentVisible && native === undefined) return
    const visible = documentVisible && native === true
    if (latest !== visible) {
      latest = visible
      changed(visible)
    }
  }
  const unsubscribe = desktop?.onWindowVisible?.(visible => {
    if (!active) return
    receivedEvent = true
    native = visible
    update()
  })
  const initial = (visible: boolean): void => {
    if (!active || receivedEvent) return
    native = visible
    update()
  }
  // Browser visibility remains available if the desktop read fails.
  void desktop?.windowVisible?.().then(initial, () => initial(true))
  doc.addEventListener('visibilitychange', update)
  update()
  return () => {
    active = false
    unsubscribe?.()
    doc.removeEventListener('visibilitychange', update)
  }
}

/** Start the window's polling only while visible. Live subscriptions stay connected. */
export function watchVisiblePolling(start: () => () => void, hidden?: () => void): () => void {
  let stop: (() => void) | undefined
  const unsubscribe = watchWindowVisibility(window, visible => {
    if (visible) stop = start()
    else {
      stop?.()
      stop = undefined
      hidden?.()
    }
  })
  return () => {
    unsubscribe()
    stop?.()
  }
}
