import { AppShell } from './AppShell'
import { ProjectBoard } from './work/ProjectBoard'
import { TopBar } from './nav/TopBar'
import type { Bot, Org, PerkosApi, Project, Task } from '../../shared/contract'

const org: Org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const project: Project = { id: 'demo', orgId: 'demo', name: 'PerkOS Runtime', goal: 'One project, several computers, your agents working together.', createdAt: 0, updatedAt: 0 }
const agents: Bot[] = ['Sparky', 'Codex', 'Claude'].map((name, i) => ({ id: `agent-${i}`, name, role: i ? 'builder' : 'assistant', runtime: 'builtin', model: '', instructions: '', createdAt: 0 }))
const crews = [{ nodeId: 'demo', name: 'Mac Studio', short: 'Mac Studio', local: true, offline: false, agents }]
const tasks: Task[] = ['Plan the next release', 'Connect the team’s computers', 'Attach screenshots as task proof', 'Keep project knowledge in sync', 'Review the board layout', 'Ship the runtime'].map((name, i) => ({ id: `demo-${i}`, projectId: 'demo', code: `TASK-${65 + i}`, name, prompt: name, status: (['Backlog', 'In progress', 'Review', 'Done'] as const)[i % 4]!, priority: 'Medium', agentId: agents[i % 3]!.id, ownerNode: 'demo', createdAt: 0, updatedAt: 0 }))
const noop = () => {}
// The isolated screenshot page has no connection to real data or agents.
if (new URLSearchParams(location.search).get('shot') === 'board') window.perkos = {
  brakes: { get: async () => ({ stopped: false }) },
  nodes: { self: async () => ({ id: 'demo', name: 'Mac Studio' }) },
  coordination: { get: async () => ({ messages: [] }) },
  onEvent: () => () => {},
} as unknown as PerkosApi
export function ShotBoard() {
  return <AppShell railExpanded={false} onRailExpanded={noop} tab="projects" onNavigate={noop} activeOrg={org} agentCount={agents.length} projectCount={1} nodeCount={0} onlineNodeCount={0} shotReady>
      <TopBar place="project" orgs={[org]} activeOrg={org} projects={[project]} project={project} agents={agents} agent={undefined} sparky={agents[0]} summary={undefined} onBusiness={noop} onNewBusiness={noop} onRenameBusiness={noop} onProjects={noop} onProject={noop} onNewProject={noop} onAgents={noop} onAgent={noop} onNewAgent={noop} onSparky={noop} />
      <ProjectBoard project={project} tasks={tasks} agents={agents} crews={crews} work={[]} onEdit={noop} chatHidden={new URLSearchParams(location.search).get('chat') === 'closed'} chat={<aside className="shot-chat"><h2>Project chat</h2><p>Sparky</p><p>The team is working on the next release. Layout changes are ready for review.</p></aside>} />
  </AppShell>
}
