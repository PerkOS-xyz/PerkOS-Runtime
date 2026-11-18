import { Settings } from 'lucide-react'
import type { NodeView } from '../../shared/contract'
import type { LogEntry } from '../../shared/logs'
import { LogsSection } from './settings/LogsSection'
import { SettingsTabs } from './settings/SettingsView'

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

export function ShotLogs() {
  return (
    <main className="stage settings" data-shot-ready>
      <header className="stage-head">
        <span className="head-tile"><Settings aria-hidden="true" /></span>
        <h1>Settings</h1>
      </header>
      <SettingsTabs tab="logs" onTab={() => {}} />
      <div className="settings-body"><LogsSection api={api} initialComputer="all" /></div>
    </main>
  )
}
