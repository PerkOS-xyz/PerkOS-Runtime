import { AppShell } from './AppShell'
import { NodesView } from './nodes/NodesView'
import { UserMenu } from './settings/UserMenu'
import type { Bot, NodeLoad, NodeView, PerkosApi, RuntimeStatus } from '../../shared/contract'

const noop = () => {}
const org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const nodes: NodeView[] = [
  { id: 'studio', name: 'Mac Studio', version: '0.0.1', state: 'online', url: 'http://studio:3170', queued: [], linkedAt: 0 },
  { id: 'mini', name: 'Mac mini', version: '0.0.1', state: 'offline', url: 'http://mini:3170', queued: [], linkedAt: 0, lastSeenAt: Date.now() - 90_000 },
]
const now = Date.now()
const runtime: RuntimeStatus = {
  id: 'codex', label: 'Codex', state: 'ready', where: 'This computer',
  local: true, detail: '', models: [], defaultModel: '', actions: [],
}
const bot: Bot = { id: 'builder', name: 'Builder', role: 'Engineer', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const activity = { loads: [], work: [], live: new Set([bot.id]) }
const linkedTeam = { bots: [{ ...bot, name: 'Reviewer', role: 'Reviewer' }], runtimes: [runtime] }

function history(at: number, cpu: number, memory: number, agents: number): NodeLoad {
  const series = Array.from({ length: 301 }, (_, i) => ({
    at: at - (300 - i) * 2_000,
    cpuBusy: cpu - 6 * Math.sin(i / 13) ** 2 - 8 * Math.sin(i / 31) ** 2,
    memoryFreePercent: 100 - memory + 4 * Math.sin(i / 50) ** 2,
    memoryUsedBytes: 32 * 1024 ** 3 * memory / 100,
    loadAverage: [cpu / 10, cpu / 12, cpu / 14] as [number, number, number],
    cores: 12,
    work: { agents, checks: agents > 1 ? 1 : 0, reviews: agents > 0 ? 1 : 0, merges: 0, queued: agents },
  }))
  return { series, latest: series.at(-1)! }
}

if (new URLSearchParams(location.search).get('shot') === 'nodes') {
  window.perkos = { nodes: { self: async () => ({ name: 'MacBook Pro', version: '21843bd', updatingTo: 'abcdef0' }) }, onEvent: () => noop } as unknown as PerkosApi
}

export function ShotNodes() {
  return <AppShell railExpanded={false} onRailExpanded={noop} projects={null} tab="nodes" onNavigate={noop} activeOrg={org} agentCount={1} projectCount={0} nodeCount={2} onlineNodeCount={1} shotReady userMenu={<UserMenu profile={{ name: 'Alex', introduced: true }} active={false} onSettings={noop} onRunSetup={noop} />}>
    <NodesView nodes={nodes} local={{ bots: [bot], runtimes: [runtime], activity, onChat: noop }}
      teams={{ studio: linkedTeam, mini: linkedTeam }} activity={{ studio: { loads: [], work: [], live: new Set() } }} loads={{
      local: history(now, 99, 88, 3),
      linked: { studio: history(now, 24, 49, 0), mini: history(now - 90_000, 72, 69, 1) },
    }} onChat={noop} />
  </AppShell>
}
