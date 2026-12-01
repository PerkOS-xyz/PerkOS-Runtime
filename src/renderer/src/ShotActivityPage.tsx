import { useState } from 'react'
import type { Bot, HealthReport, NodeView, UsageReport } from '../../shared/contract'
import type { LogEntry } from '../../shared/logs'
import { ActivityShell, isActivityTab, type ActivityTab } from './activity/ActivityView'
import { AppShell } from './AppShell'
import { HealthView } from './settings/HealthSection'
import { LogsSection } from './settings/LogsSection'
import { UsageSection } from './settings/UsageSection'

const self = { id: 'local', name: 'MacBook Pro', version: '0.1.0' }
const linked: NodeView = { id: 'studio', name: 'Mac Studio', version: '0.1.0', state: 'online', url: 'http://studio:3170', queued: [], linkedAt: 0 }

const samples = [
  ['info', 'task.finished', 'RT-18', 'Codex finished the Settings changes.'],
  ['info', 'checks.passed', 'RT-18', 'Typecheck and focused tests passed.'],
  ['warn', 'review.retry', 'RT-16', 'Review queued after the connection dropped.'],
  ['info', 'task.started', 'RT-21', 'Codex started checking the model startup.'],
  ['info', 'journal.summary', null, 'Daily journal summary recorded.'],
  ['debug', 'nodes.sync', null, 'Received 12 changes from MacBook Pro.'],
  ['info', 'task.approved', 'RT-12', 'The journal reader was approved.'],
  ['info', 'model.ready', null, 'The built-in model is ready.'],
] as const

const entries: LogEntry[] = samples.map(([level, event, taskCode, msg], index) => {
  const node = index % 2 ? linked : self
  return {
    ts: new Date(Date.now() - (index + 1) * 80_000).toISOString(),
    level, event, taskCode, msg, nodeId: node.id, computer: node.name, by: null,
    data: { computer: node.name, taskCode },
  }
})

const api = {
  nodes: { self: async () => self, list: async () => [linked] },
  projects: { list: async () => [] },
  logs: {
    queryAll: async () => ({
      entries,
      computers: [self, linked].map(({ id, name }) => ({ id, name, answered: true, truncated: true })),
      cursor: 'next',
    }),
    export: async () => false,
  },
}

const bot: Bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const usage: UsageReport = {
  today: [{ botId: bot.id, tokens: 28_400, turns: 12, limit: 50_000 }],
  week: {
    days: [15_400, 9_500, 0, 31_000, 22_200, 37_500, 28_400].map((tokens, index) => ({
      day: new Date(Date.UTC(2026, 10, 14 + index)).toISOString().slice(0, 10), tokens,
    })),
    agents: [{ key: bot.id, label: bot.name, prompt: 120_000, output: 24_000, turns: 59 }],
    models: [{ key: 'codex', label: 'Codex', prompt: 120_000, output: 24_000, turns: 59 }],
  },
  cooling: [],
}
const usageApi = { usage: { report: async () => usage }, onEvent: () => () => {} }
const health: HealthReport = {
  computers: [{ nodeId: self.id, name: self.name, local: true, online: true, agents: 3, reviewers: ['Reviewer'] }],
  problems: [],
  taskFolders: { root: '/home/inez/.config/PerkOS Bot/data-worktrees', data: '/home/inez/.config/PerkOS Bot/data', insideData: 2 },
  mainThreadWarnings: [{ at: Date.UTC(2026, 10, 20, 15), op: 'task.read', callsPerMinute: 19_668, secondsPerMinute: 14.2 }],
}

export function ShotActivityPage() {
  const shot = new URLSearchParams(location.search).get('shot')
  return <ShotActivity initialTab={shot && isActivityTab(shot) ? shot : 'usage'} />
}

export function ShotActivity({ initialTab }: { initialTab: ActivityTab }) {
  const [tab, setTab] = useState(initialTab)
  return <AppShell railExpanded={false} onRailExpanded={() => {}} tab="activity" onNavigate={() => {}}
    activeOrg={undefined} agentCount={3} projectCount={2} nodeCount={2} onlineNodeCount={2} shotReady>
    <ActivityShell tab={tab} onTab={setTab}>
      {tab === 'usage' ? <UsageSection bots={[bot]} api={usageApi} /> : tab === 'health'
        ? <HealthView report={health} /> : <LogsSection api={api} initialComputer="all" />}
    </ActivityShell>
  </AppShell>
}
