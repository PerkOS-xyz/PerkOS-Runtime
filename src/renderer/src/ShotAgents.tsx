import { BotDialog } from './BotDialog'
import { AppShell } from './AppShell'
import { AgentsView } from './agents/AgentsView'
import { shotActivity } from './shotActivity'
import type { Bot, NodeView, PerkosApi, RuntimeStatus } from '../../shared/contract'

const noop = () => {}
const nodes: NodeView[] = [
  { id: 'studio', name: 'Mac Studio', url: 'http://studio', state: 'online', linkedAt: 0, queued: [] },
  { id: 'mini', name: 'Mac mini', url: 'http://mini', state: 'offline', linkedAt: 0, lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime(), queued: [] },
]
const agent: Bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const codex: RuntimeStatus = {
  id: 'codex', label: 'Codex', where: 'Your subscription', local: false, routeClass: 'own-vendor',
  state: 'ready', detail: 'Connected', models: [], defaultModel: '', actions: [],
}

const shot = new URLSearchParams(location.search)
const accessShot = shot.get('team') === 'open'
const local: Bot = {
  ...agent, name: 'Codex 1',
  ...(accessShot && { accessCheck: { at: new Date(2026, 10, 23, 14, 30).getTime(), folderReady: true,
    passed: { read: true, edit: false, run: true, commit: false, github: true } } }),
}
if (shot.get('shot') === 'agents') {
  window.perkos = {
    onEvent: () => noop,
    runtimes: { refresh: async () => {} },
    stats: { get: async () => shotActivity(10) },
    nodes: { call: async () => shotActivity(13, true) },
  } as unknown as PerkosApi
}

export function ShotAgents() {
  return (
    <AppShell railExpanded={false} onRailExpanded={noop} tab="agents" onNavigate={noop} activeOrg={undefined} agentCount={3} projectCount={0} nodeCount={2} onlineNodeCount={1} shotReady>
      <AgentsView
        local={{ agents: [local], runtimes: [codex], activity: undefined }}
        nodes={nodes}
        teams={{
          studio: { bots: [{ ...agent, name: 'Codex 2', role: 'Reviewer' }], runtimes: [{ ...codex, routeClass: 'paid-api' }] },
          mini: { bots: [{ ...agent, name: 'Codex 3' }], runtimes: [codex] },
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
      {accessShot && shot.get('chat') === 'open' && <BotDialog bot={local} runtimes={[]} onClose={noop} onSaved={noop} />}
    </AppShell>
  )
}
