import type { AgentLoad, NodeView, RuntimeStatus, WorkState } from '../../../shared/contract'

export interface AgentActivity {
  loads: AgentLoad[]
  work: Array<Omit<WorkState, 'text'> & Partial<Pick<WorkState, 'text'>>>
  live: Set<string>
}

export function agentActivity(agentId: string, activity: AgentActivity | undefined, runtime: RuntimeStatus | undefined, node?: NodeView) {
  if (node?.state === 'offline') {
    const since = new Date(node.lastSeenAt ?? node.linkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    return { busy: false, doing: `Offline since ${since}`, load: undefined }
  }
  if (node !== undefined && activity === undefined) {
    return { busy: false, doing: 'Waiting for activity…', load: undefined }
  }
  const load = activity?.loads.find(item => item.botId === agentId)
  const run = activity?.work.find(item => item.agentId === agentId && item.state === 'working')
  const chatting = activity?.live.has(agentId) ?? false
  const doing = run !== undefined
    ? run.activity?.startsWith('Reviewing ') === true ? run.activity : `Working on ${load?.current ?? 'a task'}`
    : chatting ? 'Answering in a chat'
    : load?.current !== undefined ? `In progress: ${load.current}`
    : (load?.review ?? 0) > 0 ? `${load?.review} waiting for your review`
    : runtime?.state === 'ready' ? 'Free for the next task' : runtime?.detail ?? 'Its model is not available.'
  return { busy: run !== undefined || chatting, doing, load }
}
