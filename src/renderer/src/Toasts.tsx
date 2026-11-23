import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { X } from 'lucide-react'
import { addToast, toastOf, type Toast } from '../../shared/toasts'
import { readToastPref, subscribeToastPref } from './toast-pref'

type OpenTask = (projectId: string, taskId: string) => void

type ToastProps = { onScreen: string | undefined; onOpen: OpenTask; onOpenWaiting: () => void }
const NOTICE_DURATION_MS = 5000
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

export function Toasts(props: ToastProps) {
  const enabled = useSyncExternalStore(subscribeToastPref, readToastPref)
  return enabled ? <ActiveToasts {...props} /> : null
}

function ActiveToasts({ onScreen, onOpen, onOpenWaiting }: ToastProps) {
  const [{ list, overflow }, setStack] = useState<{ list: Toast[]; overflow: number }>({ list: [], overflow: 0 })
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const remove = useCallback((toast: Toast) => setStack(current => ({
    ...current, list: current.list.filter(entry => entry !== toast),
  })), [])

  useEffect(() => window.perkos.onEvent(event => {
    const toast = toastOf(event, onScreen)
    if (toast) setStack(current => {
      const list = addToast(current.list, toast)
      const evicted = list.length === current.list.length && !current.list.some(entry => entry.id === toast.id)
      return { list, overflow: current.overflow + Number(evicted) }
    })
  }), [onScreen])

  useLayoutEffect(() => {
    setFocused(container.current?.contains(document.activeElement) ?? false)
    if (list.length === 0 && overflow === 0) setHovered(false)
  }, [list, overflow])

  return <div ref={container} className="toasts" role="status" aria-live="polite" aria-label="Notices"
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => setFocused(container.current?.contains(event.relatedTarget) ?? false)}>
    {list.map(toast => <Notice key={toast.id} toast={toast} paused={hovered || focused} onOpen={onOpen} remove={remove} />)}
    {overflow > 0 && <button type="button" className="toast-overflow" onClick={() => {
      onOpenWaiting()
      setStack(current => ({ ...current, overflow: 0 }))
    }}>{overflow} more waiting</button>}
  </div>
}

function Notice({ toast, paused, onOpen, remove }: {
  toast: Toast; paused: boolean; onOpen: OpenTask; remove: (toast: Toast) => void
}) {
  const totalDuration = toast.durationMs ?? NOTICE_DURATION_MS
  const remaining = useRef(totalDuration)
  const [countdown, setCountdown] = useState({ duration: totalDuration, revision: 0 })
  const [closing, setClosing] = useState<Toast>()
  const leaving = closing === toast
  const reducedMotion = window.matchMedia?.(REDUCED_MOTION).matches
  const close = useCallback(() => {
    if (window.matchMedia?.(REDUCED_MOTION).matches) remove(toast)
    else setClosing(toast)
  }, [remove, toast])

  useLayoutEffect(() => {
    remaining.current = totalDuration
    setCountdown(current => ({ duration: totalDuration, revision: current.revision + 1 }))
  }, [toast, totalDuration])
  useLayoutEffect(() => {
    if (paused || toast.sticky || leaving) return
    const duration = remaining.current
    setCountdown(current => current.duration === duration ? current : { ...current, duration })
    const started = performance.now()
    const timer = window.setTimeout(close, duration)
    return () => {
      window.clearTimeout(timer)
      remaining.current = Math.max(0, duration - (performance.now() - started))
    }
  }, [toast, paused, leaving, close])

  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => remove(toast), window.matchMedia?.(REDUCED_MOTION).matches ? 0 : 300)
    return () => window.clearTimeout(timer)
  }, [leaving, remove, toast])

  const { projectId, taskId, title, body } = toast
  const content = <><strong>{title}</strong>{body && <span>{body}</span>}</>
  return <div className="toast" data-sticky={toast.sticky} data-attention={toast.durationMs !== undefined}
    data-leaving={leaving} inert={leaving} aria-hidden={leaving || undefined}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.repeat || leaving) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}>
    {taskId === undefined ? <div>{content}</div> : <button type="button" onClick={() => {
      close()
      onOpen(projectId, taskId)
    }}>{content}</button>}
    <button type="button" className="ghost" aria-label="Dismiss notice" onClick={close}><X size={16} /></button>
    {!toast.sticky && !reducedMotion && !leaving && <div className="toast-countdown" aria-hidden="true">
      <div key={`${countdown.revision}:${countdown.duration}`} className="toast-countdown-bar" style={{
        '--toast-countdown-width': `${100 * countdown.duration / totalDuration}%`,
        animationDuration: `${countdown.duration}ms`,
        animationPlayState: paused ? 'paused' : 'running',
      } as CSSProperties} />
    </div>}
  </div>
}
