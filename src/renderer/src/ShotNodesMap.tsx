import { AppShell } from './AppShell'
import { MODE_KEY, NodesView } from './nodes/NodesView'
import type { AgentActivity } from './agents/agentActivity'
import type { Bot, CheckSlots, NodeView, PerkosApi, Project, RuntimeStatus } from '../../shared/contract'
import { SPARKY_AVATAR } from '../../shared/avatars'

const noop = () => {}
const org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const nodes: NodeView[] = [
  { id: 'studio', name: 'Mac Studio', version: '0.0.1', versionCommit: '1007917abc', state: 'online', url: 'http://100.64.0.2:3170', queued: [], linkedAt: 0 },
  { id: 'mini', name: 'Mac mini', version: '0.0.1', state: 'offline', url: 'http://100.64.0.3:3170', queued: [], linkedAt: 0, lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime() },
  { id: 'box', name: 'Build box', version: '0.0.1', state: 'online', url: 'http://100.64.0.4:3170', queued: [], linkedAt: 0 },
]
const runtime = (id: string, label: string, system: string, chip: string | undefined, memoryGb: number): RuntimeStatus => ({
  id, label, where: 'On this computer', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [],
  builtin: { computer: { ...(chip === undefined ? {} : { chip }), system, arch: 'arm64', appleSilicon: system === 'macOS', memoryGb, budgetGb: memoryGb / 2 }, busy: false, models: [] },
})
const bot = (id: string, name: string, role: string, extra: Partial<Bot> = {}): Bot => ({ id, name, role, runtime: 'codex', model: '', instructions: '', createdAt: 0, ...extra })
const slots = (cores: number, count: number): CheckSlots => ({ setting: 'auto', slots: count, cores, workers: 2 })
const activity = (working: string[], review: string[]): AgentActivity => ({
  loads: [...working.map(botId => ({ botId, current: 'Draw the network map', backlog: 1, working: 1, review: 0, done: 3 })), ...review.map(botId => ({ botId, backlog: 0, working: 0, review: 1, done: 5 }))],
  work: working.map(agentId => ({ agentId, projectId: 'runtime', taskId: `task-${agentId}`, state: 'working' as const, text: '' })),
  live: new Set(),
})
const projects = [{ id: 'runtime', orgId: 'demo', name: 'Runtime', goal: '', merger: { nodeId: 'studio', agentId: 's1', name: 'Codex 1' } }] as Project[]

if (new URLSearchParams(location.search).get('shot') === 'nodes-map') {
  try { window.localStorage.setItem(MODE_KEY, 'map') } catch { /* The map is the default with linked computers. */ }
  window.perkos = {
    nodes: {
      self: async () => ({ name: 'MacBook Pro', version: '0.0.1', versionCommit: '1007917abc' }),
      call: async (id: string) => (id === 'studio' ? slots(24, 4) : slots(16, 3)),
    },
    checks: { slots: async () => slots(12, 2) },
    onEvent: () => noop,
  } as unknown as PerkosApi
}

export function ShotNodesMap() {
  return <AppShell railExpanded={false} onRailExpanded={noop} projects={null} tab="nodes" onNavigate={noop} activeOrg={org} agentCount={4} projectCount={1} nodeCount={3} onlineNodeCount={2} shotReady>
    <NodesView
      nodes={nodes}
      teams={{
        studio: { bots: [bot('s1', 'Codex 1', 'builder'), bot('s2', 'Codex 2', 'builder'), bot('s3', 'Codex 3', 'builder'), bot('s4', 'Judge', 'reviewer')], runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M2 Ultra', 64)] },
        mini: { bots: [bot('m1', 'Scout', 'researcher'), bot('m2', 'Writer', 'writer')], runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M4', 16)] },
        box: { bots: Array.from({ length: 12 }, (_, index) => bot(`b${index}`, `Runner ${index + 1}`, 'builder')), runtimes: [runtime('codex', 'Codex', 'Linux', undefined, 32)] },
      }}
      activity={{ studio: activity(['s1', 's2'], ['s4']), box: activity(['b0'], []) }}
      local={{
        id: 'laptop',
        name: 'MacBook Pro',
        bots: [bot('sparky', 'Sparky', 'assistant', { avatar: SPARKY_AVATAR }), bot('l1', 'Builder', 'builder'), bot('l2', 'Reviewer', 'reviewer')],
        runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M3 Pro', 36)],
        activity: activity(['l1'], ['l2']),
      }}
      projects={projects}
      onChat={noop}
      onEditLocal={noop}
    />
  </AppShell>
}
