import { LogsSection } from './settings/LogsSection'
import type { LogEntry } from '../../shared/logs'

const self = { id: 'laptop', name: 'Laptop' }
const linked = { id: 'studio', name: 'Studio', url: '', state: 'online' as const, linkedAt: 0, queued: [] }
const examples: Array<Pick<LogEntry, 'level' | 'event' | 'taskCode' | 'msg'>> = [
  { level: 'warn', event: 'review.failed', taskCode: 'TASK-64', msg: 'Reviewer timed out. The task is waiting for another reviewer.' },
  { level: 'info', event: 'task.done', taskCode: 'TASK-61', msg: 'Task completed.' },
  { level: 'info', event: 'check.finished', taskCode: 'TASK-61', msg: 'Typecheck and tests passed.' },
  { level: 'debug', event: 'context.trimmed', taskCode: 'TASK-62', msg: 'Trimmed old messages to fit the model’s context window.' },
  { level: 'info', event: 'task.started', taskCode: 'TASK-62', msg: 'Builder started work.' },
]
const entries = examples.map((entry, index): LogEntry => {
  const computer = index % 2 ? linked : self
  return { ...entry, ts: new Date(Date.UTC(2026, 10, 17, 19, 45 - index * 5)).toISOString(), nodeId: computer.id, computer: computer.name, by: null }
})

export function ShotLogs() {
  return (
    <main className="stage settings" data-shot-ready>
      <header className="stage-head"><h1>Settings</h1></header>
      <nav className="settings-tabs" aria-label="Settings">
        <button type="button" className="settings-tab">Health</button>
        <button type="button" className="settings-tab" aria-current="true">Logs</button>
        <button type="button" className="settings-tab">Devices</button>
      </nav>
      <div className="settings-body"><LogsSection api={{
        nodes: { self: async () => self, list: async () => [linked] },
        projects: { list: async () => [{ id: 'runtime', orgId: 'demo', name: 'PerkOS Runtime', goal: '', createdAt: 0, updatedAt: 0 }] },
        logs: { queryAll: async () => ({ entries, computers: [], cursor: 'next' }), export: async () => false },
      }} /></div>
    </main>
  )
}
