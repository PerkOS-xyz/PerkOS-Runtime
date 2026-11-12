import '@fontsource/bricolage-grotesque/400.css'
import '@fontsource/bricolage-grotesque/600.css'
import '@fontsource/bricolage-grotesque/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ShotBoard } from './ShotBoard'
import { App } from './App'
import { QuitConfirm } from './QuitConfirm'
import { RemoteGate } from './remote/RemoteGate'

const root = document.getElementById('root')
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <QuitConfirm />
      {/* The app's own window has the IPC bridge; any other device connects over the network first. */}
      {new URLSearchParams(location.search).get('shot') === 'board' ? <ShotBoard /> : 'perkos' in window ? <App /> : <RemoteGate><App /></RemoteGate>}
    </StrictMode>,
  )
}
