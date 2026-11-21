import { useEffect, useState } from 'react'
import type { HomeWorkload, Task } from '../../../shared/contract'

export function useBuilderIdle(projectId?: string, tasks?: readonly Task[]) {
  const [reading, setReading] = useState<{ projectId: typeof projectId; tasks: typeof tasks; value: HomeWorkload }>()
  useEffect(() => {
    let active = true
    let latest = 0
    const read = () => {
      const request = ++latest
      void window.perkos.home?.workload?.(projectId).then(value => {
        if (active && request === latest) setReading({ projectId, tasks, value })
      }, () => {
        if (active && request === latest) setReading(undefined)
      })
    }
    read()
    const timer = window.setInterval(read, 15_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [projectId, tasks])
  return reading?.projectId === projectId && reading?.tasks === tasks ? reading?.value : undefined
}
