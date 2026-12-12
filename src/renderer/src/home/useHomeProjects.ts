import { useMemo, useSyncExternalStore } from 'react'
import { homeBoardDetails, homeBuildingTasks, homeTaskTotals } from '../../../shared/board-stats'
import type { Bot, ProjectProgress, Task, WorkState } from '../../../shared/contract'
import { sameSnapshot } from '../snapshots'
import type { BoardStore } from '../work/activity-store'

function homeProjects(boards: BoardStore, projects: ProjectProgress[] | undefined, work: readonly Pick<WorkState, 'taskId'>[],
  bots: readonly Pick<Bot, 'id' | 'name'>[], localId: string) {
  const ids = new Set(projects?.map(project => project.projectId))
  const running = new Set(work.map(run => run.taskId))
  const agents = new Map(bots.map(bot => [bot.id, bot.name]))
  const cached = new Map<string, { tasks: Task[]; day: number; row: ProjectProgress }>()
  let current = projects

  const subscribe = (notify: () => void) => {
    const dispose = [...ids].map(id => boards.subscribeCurrentLocalTasks(id, notify))
    return () => { for (const off of dispose) off() }
  }
  const read = () => {
    if (projects === undefined || current === undefined) return
    const now = Date.now()
    const day = new Date(now).setHours(0, 0, 0, 0)
    const next = projects.map(project => {
      const id = project.projectId
      const tasks = boards.getCurrentLocalTasks(id)
      if (tasks === undefined) {
        cached.delete(id)
        return project
      }
      const previous = cached.get(id)
      if (previous?.tasks === tasks && previous.day === day) return previous.row
      const row = previous?.row ?? project
      const { pullRequests, ...counts } = homeTaskTotals(tasks, project.home?.repository === true, now)
      const home = row.home && { ...row.home, ...homeBoardDetails(tasks, row.home.repository, now), pullRequests }
      const building = homeBuildingTasks(tasks, running, agents, localId)
      const unchanged = row.total === counts.total && row.done === counts.done
        && row.review === counts.review && row.doneToday === counts.doneToday && sameSnapshot(home, row.home)
        && row.working === building.length && sameSnapshot(building, row.building ?? [])
      const updated = unchanged ? row : { ...row, ...counts, home, building, working: building.length }
      cached.set(id, { tasks, day, row: updated })
      return updated
    })
    if (next.some((row, index) => row !== current?.[index])) current = next
    return current
  }
  return { subscribe, read }
}

/** Task totals come from the same local board snapshots Inbox uses. */
export function useHomeProjects(boards: BoardStore, projects: ProjectProgress[] | undefined, work: readonly Pick<WorkState, 'taskId'>[],
  bots: readonly Pick<Bot, 'id' | 'name'>[], localId: string) {
  const { subscribe, read } = useMemo(() => homeProjects(boards, projects, work, bots, localId), [boards, projects, work, bots, localId])
  return useSyncExternalStore(subscribe, read)
}
