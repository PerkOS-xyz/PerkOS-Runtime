/** Start the window's polling only while visible. Live subscriptions stay connected. */
export function watchVisiblePolling(start: () => () => void): () => void {
  let stop: (() => void) | undefined
  const update = (): void => {
    if (document.visibilityState === 'visible') {
      stop ??= start()
    } else {
      stop?.()
      stop = undefined
    }
  }
  document.addEventListener('visibilitychange', update)
  update()
  return () => {
    document.removeEventListener('visibilitychange', update)
    stop?.()
  }
}
