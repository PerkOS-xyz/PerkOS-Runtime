import '@fontsource/bricolage-grotesque/400.css'
import '@fontsource/bricolage-grotesque/600.css'
import '@fontsource/bricolage-grotesque/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ShotHome } from './ShotHome'
import { ShotBoard } from './ShotBoard'
import { ShotNodes } from './ShotNodes'
import { ShotNodesMap } from './ShotNodesMap'
import { ShotAgents } from './ShotAgents'
import { ShotLogs } from './ShotLogs'
import { ShotSettings, shotSettingsTab } from './ShotSettings'
import { ShotDevices } from './ShotDevices'
import { ShotEditor } from './ShotEditor'
import { ShotDeskWizard } from './ShotDeskWizard'
import { ThemesSection } from './settings/ThemesSection'
import { HealthView } from './settings/HealthSection'
import { ProposalCard } from './chat/ProposalCard'
import { App } from './App'
import { Welcome } from './welcome/Welcome'
import { QuitConfirm } from './QuitConfirm'
import { RemoteGate } from './remote/RemoteGate'
import { reportLongTasks } from './long-tasks'
import { watchDecorativeMotion } from './decorative-motion'
import { listenToWindowErrors, reportWindowError, viewNow } from './ViewBoundary'
import { CrashBoundary, ReloadedNotice, ReloadPage, windowStart } from './CrashBoundary'

const root = document.getElementById('root')
if (root !== null) {
  const shot = new URLSearchParams(location.search).get('shot')
  const start = windowStart()
  watchDecorativeMotion(window)
  // Errors no view caught, and errors a boundary caught (reported once, whichever sees it first).
  listenToWindowErrors()
  if ('perkos' in window) reportLongTasks(viewNow, report => window.perkos.diagnostics.report(report))
  createRoot(root, {
    onUncaughtError: (error, info) => reportWindowError('window.uncaught', viewNow(), error, info.componentStack),
    onCaughtError: (error, info) => reportWindowError('window.render', viewNow(), error, info.componentStack),
  }).render(
    <StrictMode>
      <QuitConfirm />
      {start === 'crashed'
        // The window went more than three times in a minute: it waits for the person instead of going round again.
        ? <ReloadPage text="The window stopped several times in a minute, so it was not reloaded again by itself." />
        : (
          <CrashBoundary>
            {start === 'reloaded' && <ReloadedNotice />}
            {/* The app's own window has the IPC bridge; any other device connects over the network first. */}
            {shot === 'welcome' ? (
              <div className="first-run" data-shot-ready>
                <Welcome phase="checking" duration={10000} running checks={[]} version="0.0.2" />
              </div>
            ) : shotSettingsTab !== undefined ? <ShotSettings tab={shotSettingsTab} /> : shot === 'home' ? <ShotHome /> : (shot === 'board' || shot === 'knowledge' || (shot === 'editor' && new URLSearchParams(location.search).get('chat') === 'open') || shot === 'desk-sparky' || shot === 'desk-project-chat' || shot === 'sparky-workload' || shot === 'sparky-workload-light' || shot === 'sparky-task-stop') ? <ShotBoard /> : shot === 'nodes' ? <ShotNodes /> : shot === 'nodes-map' ? <ShotNodesMap /> : shot === 'agents' ? <ShotAgents /> : shot === 'logs' ? <ShotLogs /> : shot === 'devices' ? <ShotDevices /> : shot === 'editor' ? <ShotEditor /> : shot === 'themes' ? (
              <main className="stage settings" data-shot-ready>
                <header className="stage-head"><h1>Settings</h1></header>
                <div className="settings-body"><ThemesSection /></div>
              </main>
            ) : shot === 'health' ? (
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
            ) : shot === 'theme-proposal' ? (
              <main className="shot-chat" data-shot-ready>
                <ProposalCard active blockedReason={undefined} onDecision={() => {}} proposal={{
                  kind: 'proposal', available: true, intro: 'I suggest Matrix for this project.',
                  rows: [{ label: 'Change the project theme', setting: true,
                    details: ['Current: Ember', 'Proposed: Matrix'], theme: { current: 'ember-night', proposed: 'matrix' } }],
                }} />
              </main>
            ) : shot === 'desk-wizard' ? <ShotDeskWizard /> : 'perkos' in window ? <App /> : <RemoteGate><App /></RemoteGate>}
          </CrashBoundary>
        )}
    </StrictMode>,
  )
}
