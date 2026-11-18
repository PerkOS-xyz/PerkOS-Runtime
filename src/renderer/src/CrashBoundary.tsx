import { Component, type ErrorInfo, type ReactNode, useState } from 'react'

/** How the window was opened: after its process went and came back, as the Reload page, or as usual. */
export type WindowStart = 'reloaded' | 'crashed' | 'normal'

/**
 * Read how the main process opened the window, from the hash it gave the page, and take the hash off so that
 * pressing Reload opens the app as usual.
 */
export function windowStart(): WindowStart {
  const hash = location.hash.slice(1)
  if (hash !== 'reloaded' && hash !== 'crashed') return 'normal'
  history.replaceState(null, '', `${location.pathname}${location.search}`)
  return hash
}

/** The page a window shows instead of the app when the app stopped: what happened and a Reload button. */
export function ReloadPage({ text }: { text: string }) {
  return (
    <main className="crash-page" role="alert">
      <h1>The window stopped</h1>
      <p>{text}</p>
      <p>Your work and your agents keep going on this computer. Settings, Health lists the crash.</p>
      <button type="button" className="primary" onClick={() => location.reload()}>Reload</button>
    </main>
  )
}

/** A plain notice at the top of a window that came back by itself after its process went. */
export function ReloadedNotice() {
  const [shown, setShown] = useState(true)
  if (!shown) return null
  return (
    <div className="crash-notice" role="status">
      <span>The window stopped and was reloaded. Settings, Health lists the crash.</span>
      <button type="button" className="ghost" onClick={() => setShown(false)}>Dismiss</button>
    </div>
  )
}

/** Around the app: an error while it draws shows the Reload page instead of an empty window. */
export class CrashBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[window] The app stopped drawing', error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.failed) return <ReloadPage text="Something in the app failed while it was drawing this window." />
    return this.props.children
  }
}
