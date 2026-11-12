import { House, MonitorSmartphone, PanelLeftOpen, SquareKanban, Users } from 'lucide-react'
import { ProjectBoard } from './work/ProjectBoard'
import { TopBar } from './nav/TopBar'
import logoName from './assets/logo-name.png'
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
const tab = ({ name, Icon }: { name: string; Icon: typeof House }) => <button type="button" className="rail-tab" key={name} aria-current={name === 'Projects' ? 'page' : undefined}><Icon aria-hidden="true" /><span>{name}</span></button>
/**
 * The board inside the app's frame, for screenshots. The sidebar repeats the
 * markup the styles read in App (collapsed state, toggle, labels in spans), so
 * a narrow shot folds the sidebar to icons as the app does. Keep them in step.
 */
export function ShotBoard() {
  return <div className="app" data-rail-expanded={false} data-shot-ready>
    <nav id="app-sidebar" className="rail" aria-label="PerkOS Runtime">
      <button type="button" className="rail-toggle ghost" aria-label="Expand sidebar" aria-expanded={false} aria-controls="app-sidebar"><PanelLeftOpen size={18} /></button>
      <button type="button" className="wordmark"><img src={logoName} alt="PerkOS" /><span>Runtime</span></button>
      <div className="rail-tabs rail-tabs-home">{[{ name: 'Home', Icon: House }, { name: 'Nodes', Icon: MonitorSmartphone }].map(tab)}</div>
      <div className="rail-group" aria-label={org.name}>
        <div className="rail-group-label"><span>{org.name}</span></div>
        <div className="rail-tabs">{[{ name: 'Projects', Icon: SquareKanban }, { name: 'Agents', Icon: Users }].map(tab)}</div>
      </div>
      <div className="rail-fill" />
    </nav>
    <div className="frame">
      <TopBar place="project" orgs={[org]} activeOrg={org} projects={[project]} project={project} agents={agents} agent={undefined} sparky={agents[0]} summary={undefined} onBusiness={noop} onNewBusiness={noop} onRenameBusiness={noop} onProjects={noop} onProject={noop} onNewProject={noop} onAgents={noop} onAgent={noop} onNewAgent={noop} onSparky={noop} />
      <ProjectBoard project={project} tasks={tasks} agents={agents} crews={crews} work={[]} onEdit={noop} chatHidden={new URLSearchParams(location.search).get('chat') === 'closed'} chat={<aside className="shot-chat"><h2>Project chat</h2><p>Sparky</p><p>The team is working on the next release. Layout changes are ready for review.</p></aside>} />
    </div>
  </div>
}
