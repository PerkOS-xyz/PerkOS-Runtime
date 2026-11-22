import { useEffect, useState } from 'react'
import { AppShell } from './AppShell'
import { MODE_KEY, NodesView } from './nodes/NodesView'
import type { AgentActivity } from './agents/agentActivity'
import type { Bot, CheckSlots, NodeView, PerkosApi, Project, RuntimeStatus } from '../../shared/contract'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { seedNetworkStats } from './nodes/useNetworkStats'
import type { StatFacts, StatReview, StatStep } from '../../shared/stats'

const noop = () => {}
const org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const nodes: NodeView[] = [
  { id: 'studio', name: 'Mac Studio', fingerprint: '56E9-D81A-390B-05D2', version: '0.1.1236', versionCommit: '1007917abc', state: 'online', url: 'http://100.64.0.2:3170', queued: [], linkedAt: 0, encrypted: true },
  { id: 'mini', name: 'Mac mini', version: '0.1.1232', state: 'offline', url: 'http://100.64.0.3:3170', queued: [], linkedAt: 0, lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime(), encrypted: false },
  { id: 'box', name: 'Build box', version: '0.1.1235', state: 'online', url: 'http://100.64.0.4:3170', queued: [], linkedAt: 0 },
]
const runtime = (id: string, label: string, system: string, chip: string | undefined, memoryGb: number): RuntimeStatus => ({
  id, label, where: 'On this computer', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [],
  builtin: { computer: { ...(chip === undefined ? {} : { chip }), system, arch: 'arm64', appleSilicon: system === 'macOS', memoryGb, budgetGb: memoryGb / 2 }, busy: false, sections: [], models: [] },
})
const bot = (id: string, name: string, role: string, extra: Partial<Bot> = {}): Bot => ({ id, name, role, runtime: 'codex', model: '', instructions: '', createdAt: 0, ...extra })
const slots = (cores: number, count: number): CheckSlots => ({ setting: 'auto', slots: count, cores, workers: 2 })
const activity = (working: string[], review: string[]): AgentActivity => ({
  loads: [...working.map(botId => ({ botId, current: 'Draw the network map', backlog: 1, working: 1, review: 0, done: 3 })), ...review.map(botId => ({ botId, backlog: 0, working: 0, review: 1, done: 5 }))],
  work: working.map(agentId => ({ agentId, projectId: 'runtime', taskId: `task-${agentId}`, state: 'working' as const, text: '' })),
  live: new Set(),
})
const projects = [{ id: 'runtime', orgId: 'demo', name: 'Runtime', goal: '', merger: { nodeId: 'studio', agentId: 's1', name: 'Codex 1' } }] as Project[]

const completed = [
  { taskId: 'task-app', builder: 'laptop', agentId: 'l1', reviewer: 'studio', reviewerId: 's4' },
  { taskId: 'task-hand', builder: 'laptop', agentId: 'l1', reviewer: 'mini', reviewerId: 'm1' },
  { taskId: 'task-studio', builder: 'studio', agentId: 's2', reviewer: 'laptop', reviewerId: 'l2' },
  { taskId: 'task-mini', builder: 'mini', agentId: 'm2', reviewer: 'laptop', reviewerId: 'l2' },
  { taskId: 'task-box', builder: 'box', agentId: 'b0', reviewer: 'studio', reviewerId: 's4' },
]
const live = [
  { taskId: 'task-queued', code: 'TASK-216', builder: 'laptop', reviewer: 'studio', reviewerId: 's4', state: 'queued' },
  { taskId: 'task-reviewing', code: 'TASK-217', builder: 'box', reviewer: 'laptop', reviewerId: 'l2', state: 'reviewing' },
  { taskId: 'task-merging', code: 'TASK-218', builder: 'laptop' },
] as const

const stats = (nodeId: string, range: { from: number; to: number }): StatFacts => {
  const projectId = 'runtime'
  const steps: StatStep[] = []
  const reviews: StatReview[] = []
  for (const { taskId, builder, agentId, reviewer, reviewerId } of completed) {
    if (builder === nodeId) steps.push(
      { step: 'task.started', at: Math.max(range.from, range.to - 900_000), projectId, taskId, agentId },
      { step: 'task.run_finished', at: range.to, projectId, taskId, agentId, ms: 720_000 },
      { step: 'task.done', at: range.to, projectId, taskId, agentId },
    )
    if (reviewer === nodeId) reviews.push({
      id: `review-${taskId}`, projectId, taskId, round: 1, agentId: reviewerId, nodeId, state: 'approved',
      timedOut: false, createdAt: Math.max(range.from, range.to - 180_000), startedAt: range.to, finishedAt: range.to,
    })
  }
  for (const item of live) if ('reviewer' in item && item.reviewer === nodeId) reviews.push({
    id: `review-${item.taskId}`, projectId, taskId: item.taskId, round: 1, agentId: item.reviewerId, nodeId,
    state: item.state, timedOut: false, createdAt: range.to,
  })
  if (nodeId === 'studio') steps.push(
    { step: 'merge.merged', at: range.to, projectId, taskId: 'task-app', app: true },
    { step: 'merge.merged', at: range.to, projectId, taskId: 'task-hand', app: false },
    { step: 'merge.merging', at: range.to, projectId, taskId: 'task-merging' },
  )
  return {
    nodeId, nodeName: nodes.find(node => node.id === nodeId)?.name ?? 'MacBook Pro', ...range,
    projects, agents: [], steps, reviews,
    tasks: [
      ...completed.map(({ taskId, builder }) => ({ taskId, ownerNode: builder, status: 'Done' })),
      ...live.map(({ taskId, builder, code }) => ({ taskId, ownerNode: builder, code, status: 'Review' })),
    ],
  }
}

export function installNodesMapShotApi() {
  try {
    window.localStorage.setItem(MODE_KEY, 'map')
    window.localStorage.setItem('perkos.nodes.statsRange', '7d')
  } catch { /* Map and 7 days are the defaults. */ }
  window.perkos = {
    nodes: {
      self: async () => ({ name: 'MacBook Pro', fingerprint: '07C5-A6F2-D320-1B4F', version: '0.1.1234', versionCommit: '21843bd' }),
      call: async (id: string, method: string, [range]: [{ from: number; to: number }] = [{ from: 0, to: 0 }]) =>
        method === 'stats.get' ? stats(id, range) : id === 'studio' ? slots(24, 4) : slots(16, 3),
    },
    checks: { slots: async () => slots(12, 2) },
    stats: { get: async (range: { from: number; to: number }) => stats('laptop', range) },
    onEvent: () => noop,
  } as unknown as PerkosApi
  // The Mini was reachable earlier. Seed its last answer before mounting the offline map.
  const to = Date.now()
  seedNetworkStats(window.perkos, '7d', stats('mini', { from: to - 7 * 86_400_000, to }), to)
}

if (new URLSearchParams(location.search).get('shot') === 'nodes-map') installNodesMapShotApi()

export function ShotNodesMap() {
  const [computerCount, setComputerCount] = useState(nodes.length + 1)
  useEffect(() => {
    const changeCount = (event: Event) => setComputerCount((event as CustomEvent<number>).detail)
    window.addEventListener('shot:map-computers', changeCount)
    return () => window.removeEventListener('shot:map-computers', changeCount)
  }, [])
  const linked = nodes.slice(0, computerCount - 1)
  return <AppShell railExpanded={false} onRailExpanded={noop} projects={null} tab="nodes" onNavigate={noop} activeOrg={org} agentCount={4} projectCount={1} nodeCount={linked.length} onlineNodeCount={linked.filter(node => node.state === 'online').length} shotReady>
    <NodesView
      nodes={linked}
      teams={{
        studio: { bots: [bot('s1', 'Codex 1', 'builder'), bot('s2', 'Codex 2', 'builder'), bot('s3', 'Codex 3', 'builder'), bot('s4', 'Judge', 'reviewer')], runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M2 Ultra', 64)] },
        mini: { bots: [bot('m1', 'Scout', 'researcher'), bot('m2', 'Writer', 'writer')], runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M4', 16)] },
        box: { bots: Array.from({ length: 12 }, (_, index) => bot(`b${index}`, `Runner ${index + 1}`, 'builder')), runtimes: [runtime('codex', 'Codex', 'Linux', undefined, 32)] },
      }}
      activity={{ studio: activity(['s1', 's2'], ['s4']), box: activity(['b0'], []) }}
      local={{
        id: 'laptop',
        name: 'MacBook Pro',
        bots: [bot('sparky', 'Sparky', 'assistant', { avatar: SPARKY_AVATAR }), bot('l1', 'Builder', 'builder', { commandDeniedUntil: { runtime: Date.now() + 3600_000 } }), bot('l2', 'Reviewer', 'reviewer')],
        runtimes: [runtime('codex', 'Codex', 'macOS', 'Apple M3 Pro', 36)],
        activity: activity(['l1'], ['l2']),
      }}
      projects={projects}
      onChat={noop}
      onEditLocal={noop}
    />
  </AppShell>
}
