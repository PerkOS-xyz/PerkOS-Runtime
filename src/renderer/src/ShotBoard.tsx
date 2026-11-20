import { needsYou } from '../../shared/needs-you'
import { RailProjects } from './work/RailProjects'
import { AppShell } from './AppShell'
import { ProjectChat } from './work/ProjectChat'
import { ProjectBoard } from './work/ProjectBoard'
import { TopBar } from './nav/TopBar'
import type { Bot, Org, PerkosApi, Project, Task } from '../../shared/contract'

const org: Org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const project: Project = { id: 'demo', orgId: 'demo', name: 'PerkOS Runtime', goal: 'One project, several computers, your agents working together.', autoRun: true, reviewLimit: 2, createdAt: 0, updatedAt: 0 }
const agents: Bot[] = ['Sparky', 'Codex', 'Claude'].map((name, i) => ({ id: `agent-${i}`, name, role: i ? 'builder' : 'assistant', runtime: 'builtin', model: '', instructions: '', createdAt: 0 }))
const crews = [{ nodeId: 'demo', name: 'Mac Studio', short: 'Mac Studio', local: true, offline: false, agents }, { nodeId: 'away', name: 'The team’s linked development workstation', short: 'Development workstation', local: false, offline: true, agents: [{ ...agents[1]!, id: 'away-codex', name: 'Codex with a long agent name' }] }]
const tasks: Task[] = ['Plan the next release', 'Connect the team’s computers', 'Attach screenshots as task proof', 'Keep project knowledge in sync', 'Review the board layout', 'Ship the runtime'].map((name, i) => ({ id: `demo-${i}`, projectId: 'demo', code: `TASK-${65 + i}`, name, prompt: name, status: (['Backlog', 'In progress', 'Review', 'Done'] as const)[i % 4]!, priority: 'Medium', agentId: agents[i % 3]!.id, ownerNode: 'demo', createdAt: 0, updatedAt: 0 }))
const now = Date.now()
const density = new URLSearchParams(location.search).get('density')
const shotCrews = crews.map(crew => ({ ...crew, offline: !density && crew.offline, runtimes: [{ id: 'builtin', state: 'ready' as const }] }))
// Exercise the notice layout with both approval labels and already merged work.
Object.assign(tasks[2]!, { statusAt: now - 3 * 60 * 60_000, result: 'Ready for your review.', worktree: '/demo/task-67' })
Object.assign(tasks[4]!, { status: 'Review', statusAt: now - 60 * 60_000, result: 'Approved and awaiting merge.', dispatchState: 'awaiting_merge' })
Object.assign(tasks[5]!, { status: 'Review', result: 'Merged.', reviewNotice: 'Merged by Sparky' })
tasks[3]!.statusAt = now
// Dense proof fixture: 45 tasks, including a queue, dependencies and recent completions.
if (density) {
  tasks[0]!.parents = [tasks[1]!.id]
  tasks[1]!.dispatchState = 'working'
  tasks.push(...Array.from({ length: 39 }, (_, i): Task => ({
    ...tasks[0]!, id: `dense-${i}`, code: `TASK-${100 + i}`, name: `Board task ${i + 1}: keep the queue visible`,
    parents: [], status: i < 20 ? 'Done' : i < 30 ? 'Backlog' : 'In progress',
    dispatchState: i >= 30 ? 'queued' : undefined, updatedAt: i + 1,
    ...(i >= 35 ? { ownerNode: 'away' } : {}),
    ...(i < 20 ? { pr: `https://github.com/perkos/runtime/pull/${288 + i}` } : {}),
  })))
}
const reviewTasks: Task[] = Array.from({ length: 24 }, (_, i) => ({ ...tasks[0]!, id: `review-${i}`, name: `Check project layout ${i + 1}`, reviewAttempt: `attempt-${i}`, reviews: [{ id: `attempt-${i}`, projectId: project.id, taskId: `review-${i}`, round: 2, agentId: agents[1]!.id, agentName: 'Codex', nodeId: 'demo', nodeName: 'Mac Studio', state: 'reviewing', note: '', createdAt: 0, source: '' }] }))
const messages = [2, 4, 5].map(i => ({
  id: 'notice-' + i, taskId: tasks[i]!.id, to: 'person' as const, kind: 'question' as const,
  from: 'demo', fromName: 'Sparky', text: 'Ready for your decision', ts: now - 4 * 60 * 60_000,
}))
const attention = needsYou(project, tasks, messages)
const noop = () => {}
// The isolated screenshot page has no connection to real data or agents.
if (new URLSearchParams(location.search).get('shot') === 'board') {
  window.runtimeLifecycle = { onQuit: () => noop, answer: noop }
  window.perkos = {
    folders: { info: async () => ({ home: '/demo', picker: false }) },
    brakes: { get: async () => ({ stopped: false }) },
    nodes: { self: async () => ({ id: 'demo', name: 'Mac Studio' }) },
    stats: { get: async (range: { from: number; to: number }) => ({
      ...range, nodeId: 'demo', projects: [project], agents: [], reviews: [], tasks: [],
      steps: Array.from({ length: 5 }, (_, i) => [
        { step: 'task.run_finished', taskId: `history-${i}`, projectId: project.id, at: now - 60 * 60_000, ms: 8 * 60_000 },
        { step: 'task.finished', taskId: `history-${i}`, projectId: project.id, at: now - 60 * 60_000 },
        { step: 'task.done', taskId: `history-${i}`, projectId: project.id, at: now - 6 * 60_000 },
      ]).flat(),
    }) },
    tasks: { buildWaits: async () => density ? {
      [tasks[0]!.id]: {
        ownerNode: crews[0]!.nodeId, notice: 'Mac Studio has no build slots available because it is short of memory.',
        move: { ownerNode: crews[1]!.nodeId, ownerName: crews[1]!.short, agentId: 'away-codex', agentName: 'Codex' },
      },
    } : {} },
    coordination: { get: async () => ({ messages }) },
    onEvent: () => () => {},
  } as unknown as PerkosApi
}
export function ShotBoard() {
  const params = new URLSearchParams(location.search)
  const maximized = params.get('maximized') === 'true'
  const density = params.get('density')
  if (density) localStorage.setItem('perkos.projectBoard.compact.demo', String(density === 'compact'))
  const team = new URLSearchParams(location.search).get('team')
  if (team === 'open') localStorage.setItem('perkos.projectComputers.open.demo', JSON.stringify(crews.map(crew => crew.nodeId)))
  else localStorage.removeItem('perkos.projectComputers.open.demo')
  const joined = { projectId: project.id, orgId: org.id, name: project.name, working: true, waiting: attention.length, waitingSince: attention[0]?.since, updatedAt: 0, threads: [], nodes: [{ nodeId: undefined, short: crews[0]!.short, name: crews[0]!.name, state: 'working' as const, offline: false, orgId: org.id }] }

  return <AppShell boardMaximized={maximized} railExpanded={team === 'open' || team === 'closed'} onRailExpanded={noop} railMinimized={team === 'minimized'} projects={<RailProjects projects={[joined]} nodes={[]} openProjectId={project.id} tasks={tasks} crews={crews} onAllProjects={noop} onBoard={noop} onOpenLocal={noop} onOpenRemote={noop} onAdopt={async () => {}} />} tab="projects" onNavigate={noop} activeOrg={org} agentCount={agents.length} projectCount={1} nodeCount={0} onlineNodeCount={0} shotReady>
      <TopBar place="project" orgs={[org]} activeOrg={org} projects={[project]} project={project} agents={agents} agent={undefined} sparky={agents[0]} summary={undefined} onBusiness={noop} onNewBusiness={noop} onRenameBusiness={noop} onProjects={noop} onProject={noop} onNewProject={noop} onAgents={noop} onAgent={noop} onNewAgent={noop} onSparky={noop} />
      <ProjectBoard project={project} tasks={tasks} agents={agents} crews={shotCrews} work={[]} onEdit={noop} maximized={maximized} onMaximized={noop} chatHidden={new URLSearchParams(location.search).get('chat') === 'closed'} chat={<ProjectChat project={project} sparky={agents[0]} team={agents.slice(1)} tasks={reviewTasks} work={[]} speaker={agents[1]!.id} answering={() => false} history={Array.from({ length: 12 }, (_, i) => ({ id: `message-${i}`, role: 'user', content: `Layout check ${i + 1}: the composer stays visible while reviews and messages scroll.`, at: 0 }))} live={undefined} notice={undefined} onSpeaker={noop} onSend={noop} onCleared={noop} />} />
  </AppShell>
}
