import type { BrowserWindow, WebContents } from 'electron'

export function nativeWindowVisible(window: BrowserWindow): boolean {
  return !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

export function publishWindowVisibility(window: BrowserWindow): void {
  if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send('perkos:window-visible', nativeWindowVisible(window))
  }
}

export function trackWindowVisibility(window: BrowserWindow): void {
  const publish = () => publishWindowVisibility(window)
  window.on('show', publish)
  window.on('hide', publish)
  window.on('minimize', publish)
  window.on('restore', publish)
}

export class AppWindows {
  private readonly windows = new Set<BrowserWindow>()

  add(window: BrowserWindow): void {
    if (this.windows.has(window)) return
    this.windows.add(window)
    window.once('closed', () => this.windows.delete(window))
  }

  all(): BrowserWindow[] {
    return [...this.windows].filter(window => !window.isDestroyed())
  }

  owns(sender: WebContents, frame?: unknown): boolean {
    const window = this.of(sender)
    return window !== undefined && (frame === undefined || frame === window.webContents.mainFrame)
  }

  of(sender: WebContents): BrowserWindow | undefined {
    return this.all().find(window => window.webContents === sender)
  }

  send(channel: string, payload: unknown): void {
    for (const window of this.windows) {
      if (!window.isDestroyed()) window.webContents.send(channel, payload)
    }
  }
}
