import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { BrowserWindow, dialog, protocol, session } from 'electron'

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
  private readonly isolated = session.fromPartition('perkos-artifact-preview', { cache: false })

  constructor() {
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
    this.close()
    const host = randomUUID()
    this.root = { host, folder: root, chatId }
    const preview = new BrowserWindow({
      parent: owner, title: 'PerkOS Preview', width: 1080, height: 760,
      webPreferences: { session: this.isolated, sandbox: true, nodeIntegration: false, contextIsolation: true, spellcheck: false },
    })
    this.active = preview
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
    if (preview !== undefined && !preview.isDestroyed()) preview.destroy()
  }
}
