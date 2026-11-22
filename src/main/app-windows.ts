import type { BrowserWindow, WebContents } from 'electron'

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
