import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { WorkState } from '../../../shared/contract'
import { activityBudget, cardActivity, activityDisplay, activityParts, fitActivityBudget, isBuilderWait } from '../../../shared/activity'
import { activityStore } from './activity-store'

export function CardActivity({ taskId, nodeId, run, away, online, agent, computer }: { taskId: string; nodeId: string; run?: WorkState; away?: 'working' | 'queued'; online: boolean; agent: string; computer: string }) {
  const [, redraw] = useState(0)
  const [budget, setBudget] = useState(20)
  const element = useRef<HTMLSpanElement>(null)
  useEffect(() => activityStore.subscribe(taskId, () => redraw(n => n + 1)), [taskId])
  const now = Date.now()
  const remote = activityStore.get(taskId)
  const connected = activityStore.online(nodeId, online)
  const at = run?.state === 'queued' || away === 'queued' ? undefined : run !== undefined
    ? run.activityAt : connected && !isBuilderWait(remote?.text) ? remote?.at : undefined
  useEffect(() => {
    if (at === undefined) return
    // Redraw when the visible age changes from active to minutes or hours.
    const elapsed = Math.max(0, now - at)
    const unit = elapsed < 3_600_000 ? 60_000 : 3_600_000
    const next = at + (Math.floor(elapsed / unit) + 1) * unit
    const timer = setTimeout(() => redraw(n => n + 1), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [at, now])
  useLayoutEffect(() => {
    const el = element.current
    if (el === null) return
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    const resize = (): void => {
      const style = getComputedStyle(el)
      if (context !== null) context.font = `${style.fontSize} ${style.fontFamily}`
      const char = context?.measureText('M').width ?? 7
      // Fit on two actual rows, reserving space for a word break.
      setBudget(activityBudget(el.clientWidth, char))
    }
    const observer = new ResizeObserver(resize)
    observer.observe(el); resize()
    void document.fonts.ready.then(resize)
    return () => observer.disconnect()
  }, [])
  const state = cardActivity({ ...(run === undefined ? {} : { run }), ...(away === undefined ? {} : { away }), remote, online: connected, now, agent, computer })
  const display = activityDisplay(state, budget)
  const builderWait = isBuilderWait(state.text)
  const [head, tail] = builderWait ? [display, ''] : activityParts(display)
  useLayoutEffect(() => {
    const el = element.current
    if (el === null || (!state.moving && !state.quiet)) return
    const headEl = el.children[0]!
    const tailEl = el.children[1]!
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
    const fitted = fitActivityBudget(budget, candidate => {
      const parts = activityParts(activityDisplay(state, candidate))
      headEl.textContent = parts[0]; tailEl.textContent = parts[1]
      return el.scrollHeight <= lineHeight * 2 + 1 && el.scrollWidth <= el.clientWidth
    })
    headEl.textContent = head; tailEl.textContent = tail
    if (fitted !== budget) setBudget(fitted)
  }, [display, budget, state.moving, state.quiet])
  return <span ref={element} className="board-card-live board-card-current" role="status" aria-live="polite" aria-atomic="true" data-builder-wait={builderWait || undefined} data-moving={state.moving} data-quiet={state.quiet}><span>{head}</span><span className="board-card-activity-tail">{tail}</span></span>
}
