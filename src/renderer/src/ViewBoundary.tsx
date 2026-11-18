import { Component, type ErrorInfo, type ReactNode } from 'react'
import type { WindowErrorReport } from '../../shared/contract'

/** Errors already sent, so one that reaches both a boundary and the root's callback is reported once. */
const sent = new WeakSet<object>()

/** The names of the components in a React component stack, with nothing else from it: no props, no paths. */
export function componentNames(stack: string | null | undefined): string[] {
  const names: string[] = []
  for (const line of (stack ?? '').split('\n')) {
    const name = /^\s*(?:at\s+)?([A-Za-z_$][\w$.]*)/.exec(line)?.[1]
    if (name !== undefined && !names.includes(name)) names.push(name)
    if (names.length >= 20) break
  }
  return names
}

/**
 * Tell the app's core about an error of this window, which journals it. Never throws, and never waits.
 * The message is cut to 300 characters here too; the core cuts it again and allows 20 reports a minute.
 */
export function reportWindowError(code: WindowErrorReport['code'], view: string, error: unknown, stack?: string | null): void {
  try {
    if (typeof error === 'object' && error !== null) {
      if (sent.has(error)) return
      sent.add(error)
    }
    const message = (error instanceof Error ? error.message || error.name : String(error)).slice(0, 300)
    const api = (window as { perkos?: { diagnostics?: { report(report: WindowErrorReport): Promise<void> } } }).perkos
    void api?.diagnostics?.report({ code, view, message, components: componentNames(stack) }).catch(() => { /* A device that may not report: nothing to do. */ })
  } catch { /* Reporting an error must never cause one. */ }
}

/** The view the person is in, for the reports of errors that no view caught. Set by the app as the view changes. */
let currentView = 'window'
export function setCurrentView(view: string): void { currentView = view }
export const viewNow = (): string => currentView

/** Listen to the errors and rejections nothing caught in this window. @returns a function that stops listening. */
export function listenToWindowErrors(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const onError = (event: Event): void => {
    const failed = event as ErrorEvent
    reportWindowError('window.uncaught', currentView, failed.error ?? failed.message ?? 'Unknown error')
  }
  const onRejection = (event: Event): void => reportWindowError('window.rejection', currentView, (event as PromiseRejectionEvent).reason)
  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onRejection)
  return () => { target.removeEventListener('error', onError); target.removeEventListener('unhandledrejection', onRejection) }
}

/** Around a main view: an error while it draws shows a short message with a Reload button, and is reported once. */
export class ViewBoundary extends Component<{ view: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    reportWindowError('window.render', this.props.view, error, info.componentStack)
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <main className="stage" role="alert">
        <div className="transcript"><div className="empty">
          <h2>This view stopped. Reload it.</h2>
          <button type="button" className="primary" onClick={() => this.setState({ failed: false })}>Reload</button>
        </div></div>
      </main>
    )
  }
}
