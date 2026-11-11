import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { LayoutGroup, MotionConfig, motion, useReducedMotion } from 'motion/react'
import type { TaskStatus } from '../../../shared/contract'

const Settled = createContext({ current: false })
const Archived = createContext(false)

/** Remount for each project and cycle so navigation never shares card positions. */
export function BoardMotion({ children, readOnly }: { children: ReactNode; readOnly: boolean }) {
  const settled = useRef(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => { settled.current = true })
    return () => { cancelAnimationFrame(frame); settled.current = false }
  }, [])
  return <MotionConfig reducedMotion="user"><LayoutGroup id="board"><Settled.Provider value={settled}><Archived.Provider value={readOnly}>{children}</Archived.Provider></Settled.Provider></LayoutGroup></MotionConfig>
}

/** A column mount is an arrival only once the board has painted. */
export function BoardCardMotion({ id, status, index, children }: { id: string; status: TaskStatus; index: number; children: ReactNode }) {
  const settled = useContext(Settled)
  const readOnly = useContext(Archived)
  const reduced = useReducedMotion()
  const [arrival] = useState(() => settled.current && !readOnly)
  return <motion.li
    layout={readOnly || reduced ? false : 'position'}
    layoutId={readOnly || reduced ? undefined : `board-${id}`}
    transition={{ type: 'spring', stiffness: 420, damping: 34 }}
    className="board-card-motion"
    data-status={status}
    data-static={readOnly || reduced || !arrival ? 'true' : undefined}
    style={{ animationDelay: `${index * 30}ms` }}
  >
    {children}
    {arrival && !reduced && <motion.span aria-hidden="true" className="board-arrival-glow" initial={{ opacity: 1 }} animate={{ opacity: 0 }} transition={{ duration: 1.6, ease: 'easeOut' }} />}
  </motion.li>
}
