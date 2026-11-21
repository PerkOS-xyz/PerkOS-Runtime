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
import { ShotActivity } from './ShotActivityPage'
import { isActivityTab } from './activity/ActivityView'
import { ShotSettings, shotSettingsTab } from './ShotSettings'
import { ShotDevices } from './ShotDevices'
import { ShotEditor } from './ShotEditor'
import { ShotDeskPicker, ShotDeskWizard } from './ShotDeskWizard'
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
  const params = new URLSearchParams(location.search)
  const shot = params.get('shot')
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
            ) : shot !== null && isActivityTab(shot) ? <ShotActivity initialTab={shot} /> : shotSettingsTab !== undefined ? <ShotSettings tab={shotSettingsTab} /> : (shot === 'home' || shot === 'home-sparky-recovery') ? <ShotHome /> : (shot === 'board' || shot === 'knowledge' || (shot === 'editor' && params.get('chat') === 'open') || shot === 'desk-sparky' || shot === 'desk-project-chat' || shot === 'sparky-workload' || shot === 'sparky-workload-light' || shot === 'sparky-task-stop' || shot === 'sparky-search' || shot === 'sparky-pinned-proposal' || shot === 'sparky-chat-dark' || shot === 'sparky-chat-light' || shot === 'project-sparky-recovery') ? <ShotBoard /> : shot === 'nodes' ? <ShotNodes /> : shot === 'nodes-map' ? <ShotNodesMap /> : shot === 'agents' ? <ShotAgents /> : shot === 'devices' ? <ShotDevices /> : shot === 'editor' ? <ShotEditor /> : shot === 'theme-proposal' ? (
              <main className="shot-chat" data-shot-ready>
                <ProposalCard active at={Date.now() - 120_000} blockedReason={undefined} onDecision={() => {}} proposal={{
                  kind: 'proposal', available: true, intro: 'I suggest Matrix for this project.',
                  rows: [{ label: 'Change the project theme', setting: true,
                    details: ['Current: Ember', 'Proposed: Matrix'], theme: { current: 'ember-night', proposed: 'matrix' } }],
                }} />
              </main>
            ) : shot === 'desk-wizard' ? <ShotDeskWizard /> : shot === 'desk-picker' ? <ShotDeskPicker /> : 'perkos' in window ? <App /> : <RemoteGate><App /></RemoteGate>}
          </CrashBoundary>
        )}
    </StrictMode>,
  )
}
