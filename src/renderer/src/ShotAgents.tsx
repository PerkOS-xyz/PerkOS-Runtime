import { AppShell } from './AppShell'
import { AgentsView } from './agents/AgentsView'
import { shotActivity } from './shotActivity'
import type { Bot, NodeView, PerkosApi } from '../../shared/contract'

const noop = () => {}
const nodes: NodeView[] = [
  { id: 'studio', name: 'Mac Studio', url: 'http://studio', state: 'online', linkedAt: 0, queued: [] },
  { id: 'mini', name: 'Mac mini', url: 'http://mini', state: 'offline', linkedAt: 0, lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime(), queued: [] },
]
const agent: Bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }

if (new URLSearchParams(location.search).get('shot') === 'agents') {
  window.perkos = {
    stats: { get: async () => shotActivity(10) },
    nodes: { call: async () => shotActivity(13, true) },
  } as unknown as PerkosApi
}

export function ShotAgents() {
  return (
    <AppShell railExpanded={false} onRailExpanded={noop} tab="agents" onNavigate={noop} activeOrg={undefined} agentCount={3} projectCount={0} nodeCount={2} onlineNodeCount={1} shotReady>
      <AgentsView
        local={{ agents: [{ ...agent, name: 'Codex 1' }], runtimes: [], activity: undefined }}
        nodes={nodes}
        teams={{
          studio: { bots: [{ ...agent, name: 'Codex 2', role: 'Reviewer' }], runtimes: [] },
          mini: { bots: [{ ...agent, name: 'Codex 3' }], runtimes: [] },
        }}
        activity={{
          studio: {
            loads: [{ botId: agent.id, current: 'Check the renderer', backlog: 2, working: 1, review: 0, done: 4 }],
            work: [{ agentId: agent.id, projectId: 'demo', taskId: 'task-1', state: 'working', text: '' }],
            live: new Set(),
          },
        }}
        org={undefined}
        onChat={noop}
        onEdit={noop}
        onNew={noop}
      />
    </AppShell>
  )
}
