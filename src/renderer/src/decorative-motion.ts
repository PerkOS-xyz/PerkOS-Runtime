const IDLE_MS = 2 * 60_000
const PAUSED = 'decorative-motion-paused'
const inputEvents = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'] as const

export function watchDecorativeMotion(win: Window): () => void {
  const doc = win.document
  const root = doc.documentElement
  let lastInput = Date.now()
  let foreground = false
  let timer: number | undefined

  const update = (): void => {
    win.clearTimeout(timer)
    timer = undefined
    const visibleAndFocused = !doc.hidden && doc.hasFocus()
    const now = Date.now()
    if (visibleAndFocused && !foreground) lastInput = now
    foreground = visibleAndFocused

    const remaining = IDLE_MS - (now - lastInput)
    root.classList.toggle(PAUSED, !foreground || remaining <= 0)
    if (foreground && remaining > 0) timer = win.setTimeout(update, remaining)
  }

  const recordInput = (): void => {
    if (!foreground) return
    lastInput = Date.now()
    if (timer === undefined) update()
  }

  for (const event of inputEvents) win.addEventListener(event, recordInput, { capture: true, passive: true })
  win.addEventListener('focus', update)
  win.addEventListener('blur', update)
  doc.addEventListener('visibilitychange', update)
  update()

  return () => {
    win.clearTimeout(timer)
    for (const event of inputEvents) win.removeEventListener(event, recordInput, true)
    win.removeEventListener('focus', update)
    win.removeEventListener('blur', update)
    doc.removeEventListener('visibilitychange', update)
    root.classList.remove(PAUSED)
  }
}
