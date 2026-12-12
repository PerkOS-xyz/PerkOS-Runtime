import { useEffect, useState } from 'react'
import type { HomeWorkload, Task } from '../../../shared/contract'
import { watchVisibleRead } from '../visible-polling'

export function useBuilderIdle(projectId?: string, tasks?: readonly Task[], enabled = true) {
  const [reading, setReading] = useState<{ projectId: typeof projectId; tasks: typeof tasks; value: HomeWorkload }>()
  useEffect(() => {
    if (!enabled) return
    return watchVisibleRead(
      () => window.perkos.home?.workload?.(projectId),
      value => setReading(value === undefined ? undefined : { projectId, tasks, value }),
    )
  }, [projectId, tasks, enabled])
  return enabled && reading?.projectId === projectId && reading?.tasks === tasks ? reading?.value : undefined
}
