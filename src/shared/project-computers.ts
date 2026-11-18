import type { RunAssignment } from './work-assignments'
import type { Bot, Project, Task } from './contract'

export interface ProjectComputer {
  nodeId: string
  short: string
  local: boolean
  offline: boolean
  /** Business identity on this computer; linked computers can use different ids. */
  orgId?: string
  agents: readonly Pick<Bot, 'id' | 'name' | 'orgId'>[]
}
type Activity = { state: 'working' | 'waiting' | 'reviewing'; task: string }

/** Counts distinct agents per activity. An agent working with queued tasks appears
 * in both counts. Free means no unfinished assignment in this project. */
export function projectComputers(project: Pick<Project, 'id' | 'orgId'>, tasks: readonly Task[], work: readonly RunAssignment[], crews: readonly ProjectComputer[]) {
  const here = crews.find(crew => crew.local)?.nodeId
  const projectTasks = tasks.filter(task => task.projectId === project.id && task.status !== 'Done')
  return [...crews].sort((a, b) => Number(b.local) - Number(a.local)).map(crew => {
    const agents = crew.agents.filter(agent => agent.orgId === undefined || agent.orgId === (crew.orgId ?? project.orgId)).map(agent => {
      const activities: Activity[] = []
      for (const task of projectTasks) {
        const label = task.code ?? task.name
        if ((task.ownerNode ?? here) === crew.nodeId && task.agentId === agent.id) {
          const run = crew.local ? work.find(run => run.projectId === project.id && run.taskId === task.id && run.agentId === agent.id) : undefined
          const state = run?.state ?? task.dispatchState
          if (state === 'working' || state === 'queued' || task.status === 'In progress' || task.status === 'Backlog') {
            activities.push({ state: state === 'working' || (state !== 'queued' && task.status === 'In progress') ? 'working' : 'waiting', task: label })
          }
        }
        const review = task.reviews?.find(review => review.id === task.reviewAttempt)
        if (task.status === 'Review' && review?.nodeId === crew.nodeId && review.agentId === agent.id && (review.state === 'queued' || review.state === 'reviewing')) {
          activities.push({ state: review.state === 'reviewing' ? 'reviewing' : 'waiting', task: label })
        }
      }
      return { id: agent.id, name: agent.name, activities }
    })
    return {
      nodeId: crew.nodeId, name: crew.short, local: crew.local, offline: crew.offline, agents,
      working: agents.filter(agent => agent.activities.some(activity => activity.state === 'working')).length,
      waiting: agents.filter(agent => agent.activities.some(activity => activity.state === 'waiting')).length,
      reviewing: agents.filter(agent => agent.activities.some(activity => activity.state === 'reviewing')).length,
      free: agents.filter(agent => agent.activities.length === 0).length,
    }
  })
}
