import { HealthView } from './settings/HealthSection'

export function ShotHealth() {
  return (
    <main className="stage settings" data-shot-ready>
      <header className="stage-head"><h1>Settings</h1></header>
      <div className="settings-body">
        <HealthView report={{
          computers: [{ nodeId: 'local', name: 'PerkOS', local: true, online: true, agents: 3, reviewers: ['Reviewer'] }],
          problems: [],
          mainThreadWarnings: [{ at: Date.UTC(2026, 10, 20, 15), op: 'task.read', callsPerMinute: 19_668, secondsPerMinute: 14.2 }],
        }} />
      </div>
    </main>
  )
}
