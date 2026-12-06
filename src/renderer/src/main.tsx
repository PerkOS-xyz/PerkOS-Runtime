import '@fontsource/bricolage-grotesque/400.css'
import '@fontsource/bricolage-grotesque/600.css'
import '@fontsource/bricolage-grotesque/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { captureComponent } from './capture-views'
import { App } from './App'
import { QuitConfirm } from './QuitConfirm'
import './support/support.css'
import { ExternalSupport } from './support/SupportView'
import { RemoteGate } from './remote/RemoteGate'
import { reportLongTasks } from './long-tasks'
import { watchDecorativeMotion } from './decorative-motion'
import { listenToWindowErrors, reportWindowError, viewNow } from './ViewBoundary'
import { CrashBoundary, ReloadedNotice, ReloadPage, windowStart } from './CrashBoundary'

const root = document.getElementById('root')
if (root !== null) {
  const params = new URLSearchParams(location.search)
  const Capture = captureComponent(params)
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
            {Capture ? <Capture /> : 'perkos' in window ? <App /> : params.get('support') === '1' ? <ExternalSupport /> : <RemoteGate><App /></RemoteGate>}
          </CrashBoundary>
        )}
    </StrictMode>,
  )
}
