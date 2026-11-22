import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { X } from 'lucide-react'
import { addToast, toastOf, type Toast } from '../../shared/toasts'
import { readToastPref, subscribeToastPref } from './toast-pref'

type OpenTask = (projectId: string, taskId: string) => void

type ToastProps = { onScreen: string | undefined; onOpen: OpenTask }

export function Toasts(props: ToastProps) {
  const enabled = useSyncExternalStore(subscribeToastPref, readToastPref)
  return enabled ? <ActiveToasts {...props} /> : null
}

function ActiveToasts({ onScreen, onOpen }: ToastProps) {
  const [list, setList] = useState<Toast[]>([])
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const remove = useCallback((toast: Toast) => setList(current => current.filter(entry => entry !== toast)), [])

  useEffect(() => window.perkos.onEvent(event => {
    const toast = toastOf(event, onScreen)
    if (toast) setList(current => addToast(current, toast))
  }), [onScreen])

  useLayoutEffect(() => {
    setFocused(container.current?.contains(document.activeElement) ?? false)
    if (list.length === 0) setHovered(false)
  }, [list])

  return <div ref={container} className="toasts" role="status" aria-live="polite" aria-label="Notices"
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => setFocused(container.current?.contains(event.relatedTarget) ?? false)}>
    {list.map(toast => <Notice key={toast.id} toast={toast} paused={hovered || focused} onOpen={onOpen} remove={remove} />)}
  </div>
}

function Notice({ toast, paused, onOpen, remove }: {
  toast: Toast; paused: boolean; onOpen: OpenTask; remove: (toast: Toast) => void
}) {
  const remaining = useRef(5000)
  const [closing, setClosing] = useState<Toast>()
  const leaving = closing === toast

  useEffect(() => { remaining.current = 5000 }, [toast])
  useEffect(() => {
    if (paused || toast.sticky || leaving) return
    const started = performance.now()
    const timer = window.setTimeout(() => setClosing(toast), remaining.current)
    return () => {
      window.clearTimeout(timer)
      remaining.current -= performance.now() - started
    }
  }, [toast, paused, leaving])

  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => remove(toast), window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 300)
    return () => window.clearTimeout(timer)
  }, [leaving, remove, toast])

  const { projectId, taskId, title, body } = toast
  const content = <><strong>{title}</strong>{body && <span>{body}</span>}</>
  return <div className="toast" data-sticky={toast.sticky} data-leaving={leaving} inert={leaving} aria-hidden={leaving || undefined}>
    {taskId === undefined ? <div>{content}</div> : <button type="button" onClick={() => {
      setClosing(toast)
      onOpen(projectId, taskId)
    }}>{content}</button>}
    <button type="button" className="ghost" aria-label="Dismiss notice" onClick={() => setClosing(toast)}><X size={16} /></button>
  </div>
}
