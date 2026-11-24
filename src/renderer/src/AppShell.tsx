import type { ReactNode } from 'react'
import { Activity, ClipboardList, House, Inbox, MessagesSquare, MonitorSmartphone, PanelLeftClose, PanelLeftOpen, SquareKanban, Users, Workflow } from 'lucide-react'
import type { Org } from '../../shared/contract'
import { BusinessTile } from './nav/TopBar'
import logoName from './assets/logo-name.png'

/** The rail's sections, in PerkOS Cloud's order, with their keyboard shortcuts. */
export const TABS = [
  { id: 'home', label: 'Home', Icon: House, key: '1' },
  { id: 'inbox', label: 'Inbox', Icon: Inbox },
  { id: 'my-tasks', label: 'My tasks', Icon: ClipboardList, key: '7' },
  { id: 'my-agents-work', label: 'My agents’ work', Icon: Workflow, key: '8' },
  { id: 'projects', label: 'Projects', Icon: SquareKanban, key: '2' },
  { id: 'agents', label: 'Agents', Icon: Users, key: '3' },
  { id: 'nodes', label: 'Nodes', Icon: MonitorSmartphone, key: '4' },
  { id: 'activity', label: 'Activity', Icon: Activity, key: '6' },
  // Shown under Agents, outside the open business's group: every agent to talk to, on this computer and on the linked ones.
  { id: 'chats', label: 'Chat', Icon: MessagesSquare, key: '5' },
] as const
/** Sections that span every business, above the open business's sections. */
const GLOBAL_TABS: ReadonlySet<string> = new Set(['home', 'inbox', 'my-tasks', 'my-agents-work', 'nodes', 'activity'])
/** Sections that span every business too, shown under the open business's own: Chat lists the agents of all of them. */
const AFTER_TABS: ReadonlySet<string> = new Set(['chats'])
const SHORTCUT = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl+'

type ShellProps = {
  boardMaximized?: boolean
  railExpanded: boolean
  onRailExpanded: (expanded: boolean) => void
  /** In a wide window: the sidebar folded into a rail of icons, by the person's choice. */
  railMinimized?: boolean
  /** Left out where the sidebar cannot be minimized. */
  onRailMinimized?: (minimized: boolean) => void
  tab: string
  onNavigate: (tab: typeof TABS[number]['id']) => void
  activeOrg: Org | undefined
  agentCount: number
  projectCount: number
  nodeCount: number
  onlineNodeCount: number
  /** How many projects wait for the person, in any business and on any computer. */
  projectsWaiting?: number
  inboxCount?: number
  projects?: ReactNode
  userMenu?: ReactNode
  overlays?: ReactNode
  shotReady?: boolean
  children: ReactNode
}

/** Shared visual shell; callers own navigation, data and sidebar state. */
export function AppShell({ boardMaximized = false, railExpanded, onRailExpanded, railMinimized = false, onRailMinimized, tab, onNavigate, activeOrg, agentCount, projectCount, nodeCount, onlineNodeCount, projectsWaiting = 0, inboxCount = 0, projects, userMenu, overlays, shotReady, children }: ShellProps) {
  const inboxLabel = `Inbox, ${inboxCount} pending ${inboxCount === 1 ? 'decision' : 'decisions'}`
  const railTab = (item: typeof TABS[number]) => {
    const { id, label, Icon } = item
    if (id === 'inbox') {
      return <button key={id} type="button" className="rail-tab"
        aria-label={inboxLabel} aria-current={tab === id ? 'page' : undefined} title={inboxLabel} onClick={() => onNavigate(id)}>
        <Icon aria-hidden="true" />
        <span>{label}</span>
        {inboxCount > 0 && <span className="rail-count rail-inbox-count" aria-hidden="true">{inboxCount}</span>}
      </button>
    }
    const { key } = item
    return <button key={id} type="button" className="rail-tab"
      aria-label={id === 'my-tasks' || id === 'my-agents-work' ? label : undefined}
      aria-current={tab === id ? 'page' : undefined} title={`${label} (${SHORTCUT}${key})`} onClick={() => onNavigate(id)}>
      <Icon aria-hidden="true" />
      <span>{label}</span>
      {id === 'agents' && <span className="rail-count">{agentCount}</span>}
      {/* The one sign, from anywhere in the app, that a project waits for the person. */}
      {id === 'projects' && projectsWaiting > 0 && <span className="rail-waiting" role="img" aria-label={`${projectsWaiting} ${projectsWaiting === 1 ? 'project waits' : 'projects wait'} for you`} title={`${projectsWaiting} ${projectsWaiting === 1 ? 'project waits' : 'projects wait'} for you`} />}
      {id === 'projects' && <span className="rail-count">{projectCount}</span>}
      {id === 'nodes' && nodeCount > 0 && <span className="rail-count" title={`${onlineNodeCount} of ${nodeCount} online`}>{onlineNodeCount}/{nodeCount}</span>}
    </button>
  }
  return (
    <div className="app" data-board-maximized={boardMaximized || undefined} data-rail-expanded={railExpanded} data-rail-minimized={railMinimized || undefined} data-shot-ready={shotReady || undefined}>
      {!boardMaximized && railExpanded && <button className="rail-backdrop" type="button" aria-label="Close sidebar" onClick={() => onRailExpanded(false)} />}
      <nav id="app-sidebar" className="rail" hidden={boardMaximized} aria-label="PerkOS Runtime">
        {/* The PerkOS mark is always the first thing at the top left, and always goes Home. */}
        <div className="rail-head">
          <button type="button" className="wordmark" title="Back to Home" onClick={() => onNavigate('home')}><img src={logoName} alt="PerkOS" /></button>
          <button type="button" className="rail-toggle ghost" title={railExpanded ? 'Collapse sidebar' : 'Expand sidebar'} aria-label={railExpanded ? 'Collapse sidebar' : 'Expand sidebar'} aria-expanded={railExpanded} aria-controls="app-sidebar" onClick={() => onRailExpanded(!railExpanded)}>{railExpanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}</button>
          {/* A wide window folds the sidebar into the same rail of icons, and back. */}
          {onRailMinimized !== undefined && <button type="button" className="rail-minimize ghost" title={railMinimized ? 'Show the sidebar' : 'Minimize the sidebar'} aria-label={railMinimized ? 'Show the sidebar' : 'Minimize the sidebar'} aria-expanded={!railMinimized} aria-controls="app-sidebar" onClick={() => onRailMinimized(!railMinimized)}>{railMinimized ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button>}
        </div>
        {/* Sections only, never single items. Home spans every business; the sections under it belong to the open business, named at the top of the window; Chat, under those, spans every business again. */}
        <div className="rail-tabs rail-tabs-home">{TABS.filter(item => GLOBAL_TABS.has(item.id)).map(railTab)}</div>
        <div className="rail-group" aria-label={activeOrg === undefined ? 'This business' : activeOrg.name}>
          <div className="rail-group-label"><BusinessTile org={activeOrg} size={16} /><span title={activeOrg?.name ?? 'This business'}>{activeOrg?.name ?? 'This business'}</span></div>
          <div className="rail-tabs">{TABS.filter(item => !GLOBAL_TABS.has(item.id) && !AFTER_TABS.has(item.id)).map(railTab)}</div>
        </div>
        <div className="rail-tabs rail-tabs-after">{TABS.filter(item => AFTER_TABS.has(item.id)).map(railTab)}</div>
        {projects}
        <div className="rail-fill" />
        {userMenu}
      </nav>
      <div className="frame">{children}</div>
      {overlays}
    </div>
  )
}
