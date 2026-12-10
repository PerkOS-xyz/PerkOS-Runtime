import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { BrowserWindow, dialog, protocol, session } from 'electron'
import type { BrowserAction, ProjectBrowserFactory } from './core/project-browser'
import { previewScript } from './preview-dom'

const scheme = 'perkos-preview'
const maxBytes = 16 * 1024 * 1024
const types: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.woff': 'font/woff', '.woff2': 'font/woff2',
}
const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

export function registerPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: false } }])
}

function within(folder: string, file: string): string | undefined {
  const path = relative(folder, file)
  if (path === '' || isAbsolute(path) || path.split(sep).some(part => part.startsWith('.'))) return undefined
  return path
}

async function previewFile(folder: string, url: URL): Promise<Response> {
  const path = decodeURIComponent(url.pathname)
  if (!path.startsWith('/') || path.includes('\\') || path.includes(':') || path.includes('\0')) return new Response(null, { status: 404 })
  const candidate = resolve(folder, `.${path}`)
  const type = types[extname(candidate).toLowerCase()]
  if (type === undefined || within(folder, candidate) === undefined) return new Response(null, { status: 404 })
  const file = await realpath(candidate)
  if (within(folder, file) === undefined || extname(file).toLowerCase() !== extname(candidate).toLowerCase()) return new Response(null, { status: 404 })
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) return new Response(null, { status: 404 })
    const bytes = new Uint8Array(info.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size > maxBytes) return new Response(null, { status: 404 })
    return new Response(bytes.subarray(0, size), { headers: {
      'Content-Type': type, 'Content-Security-Policy': csp, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    } })
  } finally {
    await handle.close()
  }
}

/** One unprivileged, local preview. Assets resolve inside the selected work folder. */
export class ArtifactPreview {
  private root: { host: string; folder: string; chatId: string } | undefined
  private active: BrowserWindow | undefined
  private readonly isolated: Electron.Session
  private readonly consoleMessages: string[] = []

  constructor(partition = 'perkos-artifact-preview') {
    this.isolated = session.fromPartition(partition, { cache: false })
    this.isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false))
    this.isolated.setPermissionCheckHandler(() => false)
    this.isolated.on('will-download', event => event.preventDefault())
    this.isolated.webRequest.onBeforeRequest(({ url }, done) => done({ cancel: !this.allows(url) && !/^(?:data|blob):/.test(url) }))
    this.isolated.protocol.handle(scheme, async request => {
      const root = this.root
      if (root === undefined || request.method !== 'GET' || !this.allows(request.url)) return new Response(null, { status: 404 })
      try { return await previewFile(root.folder, new URL(request.url)) }
      catch { return new Response(null, { status: 404 }) }
    })
  }

  private allows(url: string): boolean {
    const destination = URL.parse(url)
    return destination?.protocol === `${scheme}:` && destination.host === this.root?.host
  }

  async open(owner: BrowserWindow, folder: string, chatId: string): Promise<void> {
    const root = await realpath(folder)
    const picked = await dialog.showOpenDialog(owner, {
      title: 'Preview a page from this folder', defaultPath: root, properties: ['openFile'],
      filters: [{ name: 'HTML pages', extensions: ['html', 'htm'] }],
    })
    const selected = picked.filePaths[0]
    if (picked.canceled || selected === undefined || owner.isDestroyed()) return
    const file = await realpath(selected)
    const path = within(root, file)
    if (path === undefined || !/\.html?$/i.test(path)) throw new Error('Choose an HTML page inside the agent’s work folder.')
    await this.load(root, path, chatId, owner)
  }

  async openProject(folder: string, path: string, signal: AbortSignal): Promise<void> {
    if (isAbsolute(path) || /[:\\\0]/.test(path) || within(resolve(folder), resolve(folder, path)) === undefined) {
      throw new Error('Open an HTML page inside this work folder.')
    }
    const root = await realpath(folder)
    const file = await realpath(resolve(root, path))
    const relativePath = within(root, file)
    if (relativePath === undefined || !/\.html?$/i.test(relativePath)) throw new Error('Open an HTML page inside this work folder.')
    signal.throwIfAborted()
    await this.load(root, relativePath, '')
  }

  async act(action: Exclude<BrowserAction, { action: 'open' }>): Promise<string> {
    const preview = this.active
    if (preview === undefined) throw new Error('Open a local page first.')
    if (action.action === 'console') return this.consoleMessages.join('\n') || 'The browser console is empty.'
    return await preview.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: previewScript(action) }])
  }

  async screenshot(): Promise<Buffer> {
    const preview = this.active
    if (preview === undefined) throw new Error('Open a local page first.')
    const image = await preview.webContents.capturePage(undefined, { stayHidden: true })
    if (this.active !== preview || image.isEmpty()) throw new Error('The preview closed before the screenshot.')
    return image.toPNG()
  }

  page(): string {
    const url = this.active?.webContents.getURL()
    if (!url || !this.allows(url)) throw new Error('Open a local page first.')
    const page = new URL(url)
    return page.pathname + page.search + page.hash
  }

  private async load(root: string, path: string, chatId: string, owner?: BrowserWindow): Promise<void> {
    this.close()
    const host = randomUUID()
    this.root = { host, folder: root, chatId }
    const preview = new BrowserWindow({
      parent: owner, show: owner !== undefined, title: 'PerkOS Preview', width: 1080, height: 760,
      webPreferences: { session: this.isolated, sandbox: true, nodeIntegration: false, contextIsolation: true, disableDialogs: owner === undefined, spellcheck: false },
    })
    this.active = preview
    if (owner === undefined) preview.webContents.on('console-message', event => {
      if (this.active !== preview) return
      this.consoleMessages.push(`[${event.level}] ${event.message.slice(0, 250)}`)
      if (this.consoleMessages.length > 20) this.consoleMessages.shift()
    })
    preview.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    preview.webContents.on('will-frame-navigate', event => { if (!this.allows(event.url)) event.preventDefault() })
    preview.webContents.on('will-redirect', event => event.preventDefault())
    preview.on('page-title-updated', event => event.preventDefault())
    preview.once('closed', () => {
      if (this.active === preview) this.close()
    })
    try {
      await preview.loadURL(`${scheme}://${host}/${path.split(sep).map(encodeURIComponent).join('/')}`)
    } catch (error) {
      if (this.active !== preview) return
      this.close()
      throw error
    }
  }

  async capture(owner: BrowserWindow, chatId: string, folder: string | undefined): Promise<Electron.NativeImage> {
    const preview = this.active
    const root = this.root
    if (preview === undefined || root === undefined || folder === undefined || preview.getParentWindow() !== owner || root.chatId !== chatId || root.folder !== await realpath(folder)) {
      throw new Error('Open a preview in this agent chat first.')
    }
    if (this.active !== preview) throw new Error('The preview closed before it could be captured.')
    const image = await preview.webContents.capturePage()
    if (this.active !== preview || image.isEmpty()) throw new Error('The preview closed before it could be captured.')
    return image
  }

  close(): void {
    const preview = this.active
    this.active = undefined
    this.root = undefined
    this.consoleMessages.length = 0
    if (preview !== undefined && !preview.isDestroyed()) preview.destroy()
  }
}


export function agentPreviewBrowsers(): { create: ProjectBrowserFactory; dispose(): void } {
  let owner: symbol | undefined
  let preview: ArtifactPreview | undefined
  const lifetime = new AbortController()
  return {
    create(folder, evidence) {
      const lease = Symbol()
      let loadedTree: string | undefined
      let closed = false
      const close = (): void => {
        closed = true
        if (owner !== lease) return
        owner = undefined
        preview?.close()
      }
      return {
        close,
        async act(action, turnSignal) {
          const signal = AbortSignal.any([turnSignal, lifetime.signal])
          signal.throwIfAborted()
          if (closed) throw new Error('This preview has closed.')
          if (owner !== undefined && owner !== lease) throw new Error('Another agent is using the browser preview. Try again when it finishes.')
          owner = lease
          signal.addEventListener('abort', close, { once: true })
          try {
            preview ??= new ArtifactPreview('perkos-agent-preview')
            if (action.action === 'open') {
              loadedTree = undefined
              const tree = await evidence?.tree()
              await preview.openProject(folder, action.path, signal)
              if (tree !== undefined && tree === await evidence?.tree()) loadedTree = tree
            }
            signal.throwIfAborted()
            if (action.action !== 'check') return await preview.act(action.action === 'open' ? { action: 'inspect' } : action)
            if (evidence === undefined) throw new Error('Check with screenshots from a task on the board.')
            const tree = await evidence.tree()
            signal.throwIfAborted()
            if (loadedTree !== tree) throw new Error('Reopen the page after changing the project, then repeat the interactions.')
            const path = preview.page()
            const result = await preview.act(action)
            const png = await preview.screenshot()
            if (path !== preview.page() || tree !== await evidence.tree()) throw new Error('The page or project changed during capture. Reopen and check again.')
            signal.throwIfAborted()
            const { matches } = JSON.parse(result) as { matches: boolean }
            evidence.record(action, { path, tree, matches, png })
            return result
          } finally {
            signal.removeEventListener('abort', close)
          }
        },
      }
    },
    dispose() {
      lifetime.abort()
      preview?.close()
    },
  }
}
