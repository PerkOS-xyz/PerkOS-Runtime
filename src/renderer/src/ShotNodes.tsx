import { UserMenu } from './settings/UserMenu'
import { useEffect, useState } from 'react'
import { shotActivity } from './shotActivity'
import { AppShell } from './AppShell'
import { MODE_KEY, NodesView } from './nodes/NodesView'
import type { AgentActivity } from './agents/agentActivity'
import { builderIdleLine } from '../../shared/builder-idle'
import type { Bot, NodeLoad, NodeLoadSample, NodeUnlinkCleanup, NodeView, PerkosApi } from '../../shared/contract'
import { ROUTING_VERSION, type RouterOverview, type RouterStatus } from '../../shared/routing'

const noop = () => {}
const shot = new URLSearchParams(location.search)
const org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const older: NodeView = { id: 'older', name: 'Office Mac', version: '0.1.1180', state: 'online', url: 'http://office:3170', queued: [], linkedAt: 0 }
const nodes: NodeView[] = [
  { id: 'studio', name: 'Linux workstation', builderLimitEditable: true, fingerprint: '56E9-D81A-390B-05D2', version: '0.1.1236', state: 'online', url: 'http://studio:3170', queued: [], linkedAt: 0, encrypted: true },
  { id: 'mini', name: 'Mac mini', version: '0.1.1232', state: 'offline', url: 'http://mini:3170', queued: [], linkedAt: 0, lastSeenAt: Date.now() - 90_000, encrypted: false },
  ...(shot.has('updateReport') ? [older] : []),
]
const unlinkCleanup: NodeUnlinkCleanup = {
  notes: [
    { id: 'studio-schedule', scopeId: 'global', scope: 'Global', title: 'Studio schedule' },
    { id: 'release-checklist', scopeId: 'project:runtime', scope: 'Runtime changes', title: 'Release checklist' },
  ],
  syncHistory: true,
  revision: 'shot',
}
const now = Date.now()
const agent: Bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const agentLoad = { botId: agent.id, backlog: 3, working: 1, review: 2, done: 7, current: 'Check the renderer' }
const activity: AgentActivity = { loads: [agentLoad], work: [
  { agentId: agent.id, projectId: 'runtime', taskId: 'review', taskLabel: 'TASK-7', state: 'working', phase: 'review' },
  { agentId: agent.id, projectId: 'runtime', taskId: 'next', taskLabel: 'TASK-8', state: 'queued' },
  { agentId: agent.id, projectId: 'runtime', taskId: 'later', taskLabel: 'TASK-9', state: 'queued' },
], live: new Set() }

function history(at: number, cpu: number, memory: number, agents: number, temperature?: { tempC: number; tempCriticalC: number }): NodeLoad {
  const series = Array.from({ length: 301 }, (_, i): NodeLoadSample => ({
    at: at - (300 - i) * 2_000,
    cpuBusy: cpu - 6 * Math.sin(i / 13) ** 2 - 8 * Math.sin(i / 31) ** 2,
    memoryFreePercent: 100 - memory + 4 * Math.sin(i / 50) ** 2,
    memoryUsedBytes: 32 * 1024 ** 3 * memory / 100,
    loadAverage: [cpu / 10, cpu / 12, cpu / 14] as [number, number, number],
    cores: 12,
    ...temperature,
    work: { agents, checks: agents > 1 ? 1 : 0, reviews: agents > 0 ? 1 : 0, merges: 0, queued: agents },
    limits: { builders: 3, builderSetting: agents > 1 ? 3 : 'auto', checks: agents > 1 ? 1 : 2 },
  }))
  return { series, latest: series.at(-1)! }
}

function routerOverview(): RouterOverview {
  const computer = { id: 'here', name: 'MacBook Pro' }
  const status = (nodeId: string, name: string, held: boolean): RouterStatus => ({
    nodeId, name, at: now, version: ROUTING_VERSION, stopped: false, updating: false, updatePending: false,
    takes: true, limit: held ? 0 : 3, builderSetting: nodeId === 'here' ? 3 : 'auto', working: 0, queued: 0,
    ...(shot.has('builderRoom') && nodeId === 'here' ? { builderLoad: { load: 7.3, cores: 14 } } : {}),
    ...(held ? { hold: nodeId === 'studio' && shot.has('builderRoom')
      ? { kind: 'load', load: 38, cores: 14 }
      : nodeId === 'studio'
      ? { kind: 'pressure', reason: 'temperature' }
      : { kind: 'pressure', memoryFreePercent: 7, swapUsedPercent: 89 } } : {}),
    builders: [{ id: agent.id, name: agent.name, runtime: agent.runtime, free: true }],
    projects: { runtime: { held, folder: true, builders: [agent.id] } },
  })
  return {
    computer,
    statuses: { here: status('here', computer.name, true), studio: status('studio', 'Linux workstation', true) },
    projects: [{
      id: 'runtime', name: 'Runtime changes', moves: true,
      whyNot: { here: 'held there', studio: 'held there', mini: 'not answering' },
      reviewHold: { held: ['here'], open: ['studio'] },
    }],
    lastLook: { at: now - 12_000, durationMs: 40, ready: 6, unanswered: [] },
    decisionsLastHour: 8,
  }
}

if (shot.get('shot') === 'nodes') {
  // This fixture proves the list and its load panels.
  try { window.localStorage.setItem(MODE_KEY, 'list') } catch { /* The page then picks its default. */ }
  window.perkos = {
    router: { overview: async () => routerOverview() },
    home: { workload: async () => ({ computers: [{ id: 'studio', builderSlots: { used: 0, allowed: 3 }, idleReason: builderIdleLine(3) }] }) },
    stats: { get: async () => shotActivity(10) },
    nodes: {
      self: async () => ({
        name: 'MacBook Pro', fingerprint: '07C5-A6F2-D320-1B4F', version: '0.1.1234', versionCommit: '21843bd', latestBuild: 1236,
        keepLatest: true, updatingTo: 'abcdef0', updatePendingSince: now - 45 * 60_000, updateWaitReason: 'current work', updateForcedUntil: now + 7 * 60_000,
        ...(shot.has('updateBatch') ? {
          updateForcedUntil: undefined,
          ...(shot.get('updateBatch') === 'draining' ? { updateDraining: true } : { updatePlannedAt: now + 15 * 60_000 }),
        } : {}),
        ...(shot.has('mergeUpdateWait') ? { mergeUpdateWaitSince: now - 5 * 60_000, updateWaitReason: 'merge gap' as const, updateForcedUntil: undefined } : {}),
      }),
      link: async () => ({ id: 'joining', name: 'Studio Mac', fingerprint: '56E9-D81A-390B-05D2', check: '123456' }),
      finishLink: async () => undefined,
      unlink: async () => {
        if (!shot.has('unlinkCleanup')) return undefined
        window.dispatchEvent(new Event('shot:unlink-studio'))
        return unlinkCleanup
      },
      updateNow: async () => {},
      cleanupStatus: async () => shot.has('diskUse') ? { status: 'done', freedBytes: 7.4e9 } : null,
      updateAll: async () => [
        { id: 'here', name: 'MacBook Pro', answer: 'updating' },
        { id: 'studio', name: 'Linux workstation', answer: 'after-runs' },
        { id: 'mini', name: 'Mac mini', answer: 'no-answer' },
        ...(shot.has('updateReport') ? [{ id: older.id, name: older.name, answer: 'unsupported' }] : []),
      ],
      call: async (_id: string, method: string) => method === 'nodes.builderStatus'
        ? { cores: 12, limit: 0, running: 0, queued: 0, setting: 'auto' }
        : method === 'nodes.cleanupStatus' ? null : shotActivity(13, true),
    },
    onEvent: () => noop,
  } as unknown as PerkosApi
}

export function ShotNodes() {
  const [studioUnlinked, setStudioUnlinked] = useState(false)
  useEffect(() => {
    const unlinked = () => setStudioUnlinked(true)
    window.addEventListener('shot:unlink-studio', unlinked)
    return () => window.removeEventListener('shot:unlink-studio', unlinked)
  }, [])
  const shown = shot.has('linkWaiting') ? [] : studioUnlinked ? nodes.filter(node => node.id !== 'studio') : nodes
  const localLoad = history(now, 99, 88, 3)
  const linkedLoad = history(now, 24, 49, 0, { tempC: 97.5, tempCriticalC: 100 })
  if (shot.has('diskUse')) {
    Object.assign(localLoad.latest!, { diskFreeBytes: 86e9, diskTotalBytes: 500e9,
      diskUsage: { worktrees: 24, worktreesBytes: 48e9, databaseBytes: 650e6, backupsBytes: 1.2e9, temporaryBytes: 4.8e9 } })
    Object.assign(linkedLoad.latest!, { diskFreeBytes: 29e9, diskTotalBytes: 500e9,
      diskUsage: { worktrees: 38, worktreesBytes: 63e9, databaseBytes: 920e6, backupsBytes: 2.1e9, temporaryBytes: 10.7e9 } })
  }
  return <AppShell railExpanded={false} onRailExpanded={noop} projects={null} tab="nodes" onNavigate={noop} activeOrg={org} agentCount={2} projectCount={0} nodeCount={shown.length} onlineNodeCount={shown.filter(node => node.state === 'online').length} shotReady userMenu={<UserMenu profile={{ name: 'Alex', introduced: true }} active={false} onSettings={noop} onRunSetup={noop} />}>
    <NodesView nodes={shown}
      local={{ id: 'here', name: 'MacBook Pro', bots: [{ ...agent, name: 'Codex 1', commandDeniedUntil: { project: Date.now() + 3600_000 } }], runtimes: [], activity }}
      onEditLocal={noop}
      onSignIn={noop}
      onTask={noop}
      teams={{ studio: { bots: [{ ...agent, name: 'Codex 2', role: 'Reviewer' }], runtimes: [] }, mini: { bots: [], runtimes: [] } }}
      activity={{ studio: { ...activity, work: [], loads: [{ ...agentLoad, backlog: 2, done: 4 }] } }}
      loads={{
        local: localLoad,
        linked: { studio: linkedLoad, mini: history(now - 90_000, 72, 69, 1) },
      }}
      onChat={noop}
    />
  </AppShell>
}
