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

const SUMMARY_READ_MS = 15_000
const BUILD_WAIT_READ_MS = 10_000

/** Read one visible summary at a time and ignore results from an earlier visit. */
export function watchVisibleRead<T>(
  read: () => Promise<T | undefined> | undefined,
  update: (value: T | undefined) => void,
  intervalMs: typeof SUMMARY_READ_MS | typeof BUILD_WAIT_READ_MS = SUMMARY_READ_MS,
): () => void {
  let visible = false
  let reading = false
  let generation = 0

  async function refresh(): Promise<void> {
    if (!visible || reading) return
    reading = true
    const started = generation
    let value: T | undefined
    try {
      value = await read()
    } catch {
      // The current summary is unavailable. Keep polling while visible.
    }
    reading = false
    if (started === generation) update(value)
    else if (visible) void refresh()
  }

  return watchVisiblePolling(() => {
    visible = true
    void refresh()
    const timer = intervalMs === BUILD_WAIT_READ_MS
      ? window.setInterval(() => void refresh(), BUILD_WAIT_READ_MS)
      : window.setInterval(() => void refresh(), SUMMARY_READ_MS)
    return () => {
      visible = false
      generation += 1
      window.clearInterval(timer)
    }
  })
}
