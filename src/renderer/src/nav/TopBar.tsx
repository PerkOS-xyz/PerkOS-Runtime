import type { CSSProperties, ReactNode, Ref } from 'react'
import { Activity, BookOpen, Globe, Inbox, LifeBuoy, LayoutGrid, MessagesSquare, MonitorSmartphone, PencilLine, Plus, Settings } from 'lucide-react'
import type { Bot, HomeSummary, Org, Project } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { EmergencyStopButton, useEmergencyStop } from './EmergencyStop'
import { Crumb } from './Crumb'
import { useOnDevice } from '../remote/device'

/** FNV-1a, so a business keeps its colour. */
function hue(name: string): number {
  let value = 0x811c9dc5
  for (let i = 0; i < name.length; i += 1) value = Math.imul(value ^ name.charCodeAt(i), 0x01000193)
  return (value >>> 0) % 360
}

/** A business's coloured tile with its first letter. */
export function BusinessTile({ org, size }: { org: Org | undefined; size: number }) {
  const h = hue(org?.name ?? '')
  return (
    <span className="business-tile" style={{ width: size, height: size, fontSize: Math.round(size * 0.44), '--tile-hue': h, '--tile-hue-end': (h + 50) % 360 } as CSSProperties} aria-hidden="true">
      {(org?.name.trim()[0] ?? 'B').toUpperCase()}
    </span>
  )
}

export type Place = 'home' | 'inbox' | 'projects' | 'project' | 'agents' | 'chat' | 'chats' | 'settings' | 'support' | 'documentation' | 'activity' | 'nodes' | 'node-chat'

const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

/**
 * Where you are, as in PerkOS Cloud: the business first, then the project or
 * the agent. Home spans every business, so it shows no business. Each step
 * opens a menu to go to a sibling or make a new one; switching business keeps
 * the section and leaves the other business's project or agent behind.
 */
export function TopBar({ place, computer, orgs, activeOrg, projects, project, agents, agent, sparky, summary, notifications, notificationsRef, onBusiness, onNewBusiness, onRenameBusiness, onProjects, onProject, onProjectSettings, onNewProject, onAgents, onAgent, onNewAgent, onSparky }: {
  place: Place
  /** On another computer's agent: where, such as "Builder on Mac Studio". */
  computer?: string
  orgs: Org[]
  activeOrg: Org | undefined
  /** The open business's projects and agents. */
  projects: Project[]
  project: Project | undefined
  agents: Bot[]
  agent: Bot | undefined
  sparky: Bot | undefined
  summary: HomeSummary | undefined
  notifications?: ReactNode
  notificationsRef?: Ref<HTMLDivElement> | undefined
  onBusiness: (orgId: string) => void
  onNewBusiness: () => void
  onRenameBusiness: (org: Org) => void
  onProjects: () => void
  onProject: (projectId: string) => void
  onProjectSettings?: (() => void) | undefined
  onNewProject: () => void
  onAgents: () => void
  onAgent: (botId: string) => void
  onNewAgent: () => void
  /** Sparky, from anywhere: the project chat inside a project, Home elsewhere. */
  onSparky: () => void
}) {
  // Agents are made at a computer: a paired phone or browser is not offered it.
  const onDevice = useOnDevice()
  const waiting = (orgId: string): number => summary?.review.filter(item => item.orgId === orgId).length ?? 0
  const tasksOf = (projectId: string): number | undefined => summary?.projects.find(item => item.projectId === projectId)?.total

  const business = (
    <Crumb
      lead={<BusinessTile org={activeOrg} size={22} />}
      label={activeOrg?.name ?? 'Business'}
      heading="Your businesses"
      items={orgs.map(org => ({
        id: org.id,
        label: org.name,
        lead: <BusinessTile org={org} size={20} />,
        ...(waiting(org.id) > 0 ? { meta: `${waiting(org.id)} to review` } : {}),
        checked: org.id === activeOrg?.id,
        onPick: () => onBusiness(org.id),
      }))}
      actions={[
        { label: 'New business', Icon: Plus, onPick: onNewBusiness },
        ...(activeOrg === undefined ? [] : [{ label: `Rename ${activeOrg.name}`, Icon: PencilLine, onPick: () => onRenameBusiness(activeOrg) }]),
      ]}
    />
  )

  const brakes = useEmergencyStop()
  return (
    <header className="topbar">
      <nav className="topbar-path" aria-label="Where you are">
        {place === 'home' && (
          <span className="crumb-global"><Globe aria-hidden="true" />All businesses<span className="crumb-global-meta">{plural(orgs.length, 'business', 'businesses')}</span></span>
        )}
        {place === 'inbox' && <span className="crumb-global" aria-current="page"><Inbox aria-hidden="true" />Inbox</span>}
        {place === 'documentation' && <span className="crumb-global" aria-current="page"><BookOpen aria-hidden="true" />Documentation</span>}
        {place === 'support' && <span className="crumb-global" aria-current="page"><LifeBuoy aria-hidden="true" />Support</span>}
        {place === 'settings' && <span className="crumb-global"><Settings aria-hidden="true" />Settings</span>}
        {place === 'activity' && <span className="crumb-global"><Activity aria-hidden="true" />Activity</span>}
        {place === 'chats' && <span className="crumb-global"><MessagesSquare aria-hidden="true" />Chat<span className="crumb-global-meta">every agent, here and on your other computers</span></span>}
        {(place === 'nodes' || place === 'node-chat') && (
          <span className="crumb-global"><MonitorSmartphone aria-hidden="true" />Nodes{computer !== undefined && <span className="crumb-global-meta">{computer}</span>}</span>
        )}
        {(place === 'projects' || place === 'project') && (
          <>
            {business}
            <span className="topbar-slash" aria-hidden="true">/</span>
            <Crumb
              current
              lead={project === undefined ? <LayoutGrid className="crumb-icon" aria-hidden="true" /> : <span className="project-mark" aria-hidden="true" />}
              label={project?.name ?? 'Projects'}
              heading={`Projects in ${activeOrg?.name ?? 'this business'}`}
              items={projects.map(item => {
                const count = tasksOf(item.id)
                return { id: item.id, label: item.name, lead: <span className="project-mark" aria-hidden="true" />, ...(count === undefined ? {} : { meta: plural(count, 'task') }), checked: item.id === project?.id, onPick: () => onProject(item.id) }
              })}
              actions={[
                ...(place !== 'project' || onProjectSettings === undefined ? [] : [{ label: 'Project settings', Icon: Settings, onPick: onProjectSettings }]),
                { label: 'All projects', Icon: LayoutGrid, onPick: onProjects },
                { label: 'New project', Icon: Plus, onPick: onNewProject },
              ]}
            />
          </>
        )}
        {(place === 'agents' || place === 'chat') && (
          <>
            {business}
            <span className="topbar-slash" aria-hidden="true">/</span>
            <Crumb
              current
              lead={agent === undefined ? <LayoutGrid className="crumb-icon" aria-hidden="true" /> : <AgentOrb name={agent.name} role={agent.role} {...faceOf(agent)} size={22} />}
              label={agent?.name ?? 'Agents'}
              heading={`Agents in ${activeOrg?.name ?? 'this business'}`}
              items={agents.map(item => ({ id: item.id, label: item.name, lead: <AgentOrb name={item.name} role={item.role} {...faceOf(item)} size={20} />, ...(item.role === '' ? {} : { meta: item.role }), checked: item.id === agent?.id, onPick: () => onAgent(item.id) }))}
              actions={[
                { label: 'All agents', Icon: LayoutGrid, onPick: onAgents },
                ...(onDevice ? [] : [{ label: 'New agent', Icon: Plus, onPick: onNewAgent }]),
              ]}
            />
          </>
        )}
      </nav>
      <EmergencyStopButton state={brakes} />
      {place !== 'home' && sparky !== undefined && (
        <button type="button" className="topbar-sparky" onClick={onSparky} title={place === 'project' ? 'Open the project chat Sparky coordinates' : 'Talk to Sparky on Home'}>
          <AgentOrb name={sparky.name} role={sparky.role} {...faceOf(sparky)} size={22} />
          Ask {sparky.name}
        </button>
      )}
      {(notifications !== undefined || notificationsRef !== undefined) &&
        <div className="topbar-notifications" ref={notificationsRef}>{notifications}</div>}
    </header>
  )
}
