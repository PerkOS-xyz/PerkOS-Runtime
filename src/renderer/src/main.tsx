import '@fontsource/bricolage-grotesque/400.css'
import '@fontsource/bricolage-grotesque/600.css'
import '@fontsource/bricolage-grotesque/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ShotBoard } from './ShotBoard'
import { ShotAgents } from './ShotAgents'
import { ShotLogs } from './ShotLogs'
import { ThemesSection } from './settings/ThemesSection'
import { App } from './App'
import { QuitConfirm } from './QuitConfirm'
import { RemoteGate } from './remote/RemoteGate'

const root = document.getElementById('root')
if (root !== null) {
  const shot = new URLSearchParams(location.search).get('shot')
  createRoot(root).render(
    <StrictMode>
      <QuitConfirm />
      {/* The app's own window has the IPC bridge; any other device connects over the network first. */}
      {shot === 'board' ? <ShotBoard /> : shot === 'agents' ? <ShotAgents /> : shot === 'logs' ? <ShotLogs /> : shot === 'themes' ? (
        <main className="stage settings" data-shot-ready>
          <header className="stage-head"><h1>Settings</h1></header>
          <div className="settings-body"><ThemesSection /></div>
        </main>
      ) : 'perkos' in window ? <App /> : <RemoteGate><App /></RemoteGate>}
    </StrictMode>,
  )
}
