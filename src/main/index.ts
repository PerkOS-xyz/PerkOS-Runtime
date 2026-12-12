/**
 * Electron entry: starts the core, opens the window, and connects the two.
 * The window is sandboxed with context isolation; it only reaches the core
 * through the preload bridge.
 */
import { AutoUpdate, recordUpdateLaunch, recordUpdateReady, runUpdateCommand, updateEnabled, verifiedMergeTree, verifyUpdateTag, type PendingUpdateWait } from './core/auto-update'
import { scheduledMainChecks } from './core/update-evidence'
import { githubRepo } from './core/git'
import { checkLine } from './core/check-line'
import { savedNodeLinks } from './core/node-key'
import { ownedListeners } from './core/nodes'
import { backupDatabase } from './core/update-backup'
import { readJson, writeJson } from './core/store'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, nativeTheme, powerMonitor, powerSaveBlocker, safeStorage, screen, shell } from 'electron'
import { CrashKeeper, guardProcess, guardWindow, recordStartFailure, reportWatchdogEvents, startCrashReporter } from './crashes'
import icon from '../../resources/icon.png?asset'
import { connectBridge } from './bridge'
import { registerPreviewScheme } from './artifact-preview'
import { Themes } from './plugins/themes'
import { AppWindows, trackWindowVisibility } from './app-windows'
import { timed } from './core/perf'
import { connectSpeech } from './speech'
import { allowsMicrophone } from '../shared/speech'
import { sparkyChatProject } from '../shared/chats'
import { sparkyOf } from '../shared/setup'
import { pathToFileURL } from 'node:url'
import { keepRunning } from './lifecycle'
import { networkNotices, themeNotices } from '../shared/trademarks'
import { applicationMenu, MENU_NAME, type MenuPlace, trayPlaces } from './menu'
import { acquireInstanceLock } from './instance-lock'
import { restartAfterUpdate } from './update-restart'
import { SparkyDrafts } from './sparky-drafts'
import { startWatchdog } from './watchdog'
import { shutdownBuiltinEngines } from './plugins/runtime-builtin/engine'
import { journalNoticeFailures, notifyApprovals, notifyClosedLinks, notifyLinkRequests, notifyWork, showNotice } from './notify'
import { notifyHeldLendingPatches } from './plugins/lending'
import { noteStopping, startCore } from './core/app'
import statsWorker from './core/stats-worker?nodeWorker'
import { journalProcessErrors } from './core/process-errors'
import { accountName } from './core/account-name'
import { electronLoad } from './electron-load'
import { runtimeDataPaths } from './runtime-data-path'
import { confirmReach } from './reach-confirm'
import type { SecretBox } from './core/secrets'

/** Keys are encrypted with the system keychain. Linux without a keyring falls back to a fixed password, which does not count. */
const keychain: SecretBox = {
  available: async () => (await safeStorage.isAsyncEncryptionAvailable())
    && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
  encrypt: async plain => safeStorage.encryptStringAsync(plain),
  decrypt: async data => (await safeStorage.decryptStringAsync(data)).result,
}

declare const __PERKOS_VERSION__: string
declare const __PERKOS_COMMIT__: string
declare const __PERKOS_DATE__: string

/** The crash keeper of `main`, shared so a start that failed can journal why before `app.exit(1)`. */
let startKeeper: CrashKeeper | undefined

async function main(): Promise<void> {
  if (process.platform === 'darwin') {
    // Electron chooses the Keychain service from its internal name during startup.
    // Keep the service used by existing profiles when the bundle is named PerkOS.
    app.setName('PerkOS Bot')
  }
  const { dataDir, electronDir } = runtimeDataPaths(app.getPath('appData'), process.env['PERKOS_DATA_DIR'])
  mkdirSync(electronDir, { recursive: true })
  app.setPath('userData', electronDir)
  // Before the app is ready: dumps stay in the data folder and nothing is uploaded.
  const crashes = new CrashKeeper({ version: __PERKOS_VERSION__, commit: __PERKOS_COMMIT__ })
  try { startCrashReporter(app, crashReporter, dataDir) } catch (error) { crashes.record('warn', 'crash_reporter.failed', 'The crash reporter did not start', { message: String(error) }) }
  startKeeper = crashes
  guardProcess(crashes, process, app)
  if (!app.requestSingleInstanceLock({ dataDir })) { app.exit(0); return }
  const root = resolve(import.meta.dirname, '../..')
  const release = acquireInstanceLock(dataDir)
  if (!release) { app.exit(0); return }
  let acknowledgeUpdateQuit: (() => void) | undefined
  let stoppedCleanly = false
  process.once('exit', code => {
    try { if (code === 0 && stoppedCleanly) acknowledgeUpdateQuit?.() }
    catch (error) { crashes.record('warn', 'watchdog.failed', 'Could not confirm the updated app quit', { message: String(error) }) }
    finally { release() }
  })
  try { recordUpdateLaunch(dataDir, root, __PERKOS_COMMIT__) }
  catch (error) { crashes.record('warn', 'watchdog.failed', 'Could not record the update launch', { message: String(error) }) }
  let primaryWindow: BrowserWindow | undefined
  let openRequested = false
  let windowPainted = false
  const showPrimary = (): void => {
    openRequested = true
    if (!primaryWindow || !windowPainted) return
    if (primaryWindow.isMinimized()) primaryWindow.restore()
    primaryWindow.show()
    primaryWindow.focus()
  }
  app.on('second-instance', showPrimary)
  registerPreviewScheme()
  await app.whenReady()
  if (process.platform === 'win32') app.setAppUserModelId('com.perkos.runtime')
  // Without this, macOS shows Electron's dock icon while the app runs from source.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(icon)
  // Other devices get the same window, built next to this file.
  let startLinks = (): void => undefined
  const linksReady = new Promise<void>(resolve => { startLinks = resolve })
  const { ctx, remote } = await startCore({
    statsWorker,
    dataDir, box: keychain, defaultName: accountName, openUrl: url => void shell.openExternal(url),
    ...electronLoad(() => app.getAppMetrics()),
    windowState: () => {
      if (!primaryWindow || primaryWindow.isDestroyed()) return 'no-window'
      if (primaryWindow.isMinimized()) return 'minimized'
      return primaryWindow.isVisible() ? 'visible' : 'hidden'
    },
    linksReady,
    remote: { webRoot: join(import.meta.dirname, '../renderer') },
    build: { version: __PERKOS_VERSION__, commit: __PERKOS_COMMIT__, date: __PERKOS_DATE__ },
  })
  await ctx.plugin(Themes, { dataDir })
  ipcMain.handle('perkos:themes.list', () => ctx.themes.list())
  ctx.effect(() => () => ipcMain.removeHandler('perkos:themes.list'))
  crashes.attach(ctx.log)
  // Errors nobody caught, journalled as error.caught; the crash record above is unchanged.
  journalProcessErrors(process, () => ctx.get('log'))
  journalNoticeFailures(error => ctx.get('log')?.error('app.notify', 'notify.ts showNotice', error, { expected: true }))
  const watchdogWindow = join(dataDir, 'watchdog', 'restart-window.json')
  const recovered = readJson(watchdogWindow, {}) as { hidden?: boolean }
  const restartFile = join(dataDir, 'update-window.json')
  const restart = readJson(restartFile, {}) as { hidden?: boolean; relaunched?: boolean }
  const startHidden = restart.hidden ?? recovered.hidden ?? false
  if (recovered.hidden !== undefined) writeJson(watchdogWindow, {})
  const watchdog = startWatchdog({
    dataDir, root: app.isPackaged ? dataDir : root, port: remote.port,
    hidden: () => primaryWindow && !primaryWindow.isDestroyed() && windowPainted ? !primaryWindow.isVisible() : startHidden,
    quit: () => app.quit(),
    failed: error => crashes.record('warn', 'watchdog.failed', 'The app watchdog failed', { message: String(error) }),
    ...(app.isPackaged ? { executable: process.execPath } : {}),
  })
  try {
    const self = ctx.nodes.self()
    reportWatchdogEvents(dataDir, crashes, self.name, message => {
      for (const project of ctx.projects.list()) {
        if (ctx.health.worksOn(project, self.id)) ctx.coordinator.notify(project.id, message)
      }
    })
  } catch (error) {
    crashes.record('warn', 'watchdog.failed', 'Could not report watchdog events', { message: String(error) })
  }
  // Back from sleep: reach the linked computers now instead of after the current pause.
  powerMonitor.on('resume', () => ctx.nodes.wake())
  const keepAwake = ctx.work.keepComputerAwake(powerSaveBlocker)
  // Once a day, sweep leftovers while the computer is idle.
  ctx.effect(() => ctx.housekeeping.start())

  // Room for a project's chat beside its four columns, on screens that have it.
  const area = screen.getPrimaryDisplay().workAreaSize
  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    width: Math.min(1440, area.width),
    height: Math.min(900, area.height),
    minWidth: 960,
    minHeight: 620,
    title: MENU_NAME,
    icon,
    backgroundColor: '#0d0a09',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  }
  const window = new BrowserWindow(windowOptions)
  if (process.platform === 'win32') window.on('session-end', watchdog.stop)
  primaryWindow = window
  const windows = new AppWindows()
  windows.add(window)
  trackWindowVisibility(window)
  window.on('show', watchdog.refresh)
  window.on('hide', watchdog.refresh)
  writeJson(restartFile, {})
  window.once('ready-to-show', () => {
    windowPainted = true
    if (openRequested) showPrimary()
    else if (!startHidden) window.show()
  })
  const setNavigationRules = (target: BrowserWindow): void => {
    target.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
      return { action: 'deny' }
    })
    target.webContents.on('will-navigate', event => event.preventDefault())
  }
  setNavigationRules(window)

  const appUrl = new URL(process.env['ELECTRON_RENDERER_URL'] ?? pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href).href
  const projectUrls = new WeakMap<BrowserWindow, string>()
  const pageForWindow = (owner: BrowserWindow): string | undefined => owner === window ? appUrl.split('#')[0] : projectUrls.get(owner)
  const fromAppWindow = (event: Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame'>): boolean => {
    const owner = windows.of(event.sender)
    const frame = event.senderFrame
    if (owner === undefined || frame == null || frame !== owner.webContents.mainFrame) return false
    return frame.url.split('#')[0] === pageForWindow(owner)
  }
  ipcMain.handle('perkos:power.keepAwake', (event, enabled?: unknown) => {
    if (!fromAppWindow(event)) throw new Error('Change this setting in the desktop app.')
    if (enabled === undefined) return keepAwake.enabled
    if (typeof enabled !== 'boolean') throw new Error('Choose On or Off.')
    return keepAwake.setEnabled(enabled)
  })
  ctx.effect(() => () => ipcMain.removeHandler('perkos:power.keepAwake'))
  // The native dialog can open and close while the renderer is stalled.
  const showHangNotice = (owner: BrowserWindow) => (options: Electron.MessageBoxOptions) => dialog.showMessageBox(owner, options)
  guardWindow(crashes, window, { showHangNotice: showHangNotice(window), recoveryUrl: appUrl })
  // In system mode Electron follows macOS and updates the renderer's media query.
  const setAppearance = (event: Electron.IpcMainEvent, source: unknown): void => timed('window.call.appearance', () => {
    if (!fromAppWindow(event)) return
    if (source === 'system' || source === 'dark' || source === 'light') nativeTheme.themeSource = source
  })
  ipcMain.on('perkos:appearance', setAppearance)
  window.once('closed', () => ipcMain.removeListener('perkos:appearance', setAppearance))
  const drafts = new SparkyDrafts(join(dataDir, 'sparky-drafts.json'))
  const sparkyDraft = (event: Electron.IpcMainEvent, key: unknown, text?: unknown): void => {
    if (!fromAppWindow(event) || typeof key !== 'string' || !/^(home|(?:project|team):[\w-]+)$/.test(key)) {
      event.returnValue = null
      return
    }
    if (text === undefined) event.returnValue = drafts.read(key)
    else if (typeof text === 'string') {
      try { drafts.write(key, text); event.returnValue = true }
      catch (error) { ctx.log.error('work.step', 'Save Sparky draft', error); event.returnValue = false }
    } else event.returnValue = null
  }
  ipcMain.on('perkos:sparky-draft', sparkyDraft)
  window.once('closed', () => ipcMain.removeListener('perkos:sparky-draft', sparkyDraft))
  const allowsWindowMicrophone = (contents: Electron.WebContents | null, permission: string, mainFrame: boolean, url: string | undefined, mediaTypes?: string[]): boolean => {
    if (contents === null || !mainFrame) return false
    const owner = windows.of(contents)
    const page = owner && pageForWindow(owner)
    return page !== undefined && allowsMicrophone(permission, true, url?.split('#')[0] ?? '', page, mediaTypes)
  }
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowsWindowMicrophone(contents, permission, details.isMainFrame, details.requestingUrl, 'mediaTypes' in details ? details.mediaTypes : []))
  })
  window.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowsWindowMicrophone(contents, permission, details.isMainFrame === true, details.requestingUrl, details.mediaType === 'audio' ? ['audio'] : []))
  const stopSpeech = connectSpeech(windows, dataDir, (owner, frameUrl) => {
    const url = owner === window ? owner.webContents.getURL() : frameUrl
    return url.split('#')[0] === pageForWindow(owner)
  }, (step, detail) => ctx.log.write('info', 'voice.step', { data: { ...detail, step } }))
  const openWindow = (projectId?: string): void => {
    const url = new URL(appUrl)
    url.search = new URLSearchParams(projectId === undefined ? { home: '1' } : { project: projectId }).toString()
    const target = new BrowserWindow(windowOptions)
    target.once('ready-to-show', () => target.show())
    setNavigationRules(target)
    windows.add(target)
    trackWindowVisibility(target)
    projectUrls.set(target, url.href.split('#')[0] ?? '')
    guardWindow(crashes, target, { showHangNotice: showHangNotice(target) })
    const loading = process.env['ELECTRON_RENDERER_URL'] !== undefined
      ? target.loadURL(url.href)
      : target.loadFile(join(import.meta.dirname, '../renderer/index.html'), { search: url.search })
    void loading.catch(error => {
      if (target.isDestroyed()) return
      target.destroy()
      ctx.log.error('window.render', 'Open window', error)
    })
  }
  const disconnect = connectBridge(ctx, window, remote, windows, openWindow)
  // An approval waiting on a linked computer, or here while the window is behind, reaches the person anyway.
  const stopApprovals = notifyApprovals(ctx, window)
  const stopWork = notifyWork(ctx, window)
  const stopClosed = notifyClosedLinks(ctx, window)
  const stopLinkRequests = notifyLinkRequests(ctx, window)
  const stopHeldLendingPatches = notifyHeldLendingPatches(ctx, remote.lendingDesk, window, dialog)
  const stopLendingNotices = ctx.on('lending/notice', (seat, notice) => {
    if (window.isDestroyed()) return
    const message = notice === 'ended' ? 'The grant ended.'
      : notice === 'warning' ? 'The grant reached 80% of a budget.'
        : 'Recorded usage reached a grant budget.'
    try {
      showNotice(window, 'Lending grant', `${seat} · ${message}`, 'devices')
    } catch (error) {
      ctx.log.error('app.notify', 'Lending grant notice', error, { expected: true })
    }
  })
  ctx.nodes.confirmDiscardOutbox = async (name, count, ended) => {
    if (window.isDestroyed()) return false
    const messages = `${count} unsent ${count === 1 ? 'message' : 'messages'}`
    const choice = await dialog.showMessageBox(window, {
      type: 'question',
      message: ended ? `Discard ${messages} for ${name}?` : `Unlink from ${name} and discard ${messages}?`,
      ...(ended ? { detail: 'Kept messages stay on this computer and will not be sent.' } : {}),
      buttons: [ended ? 'Keep messages' : 'Keep link', ended ? 'Discard messages' : 'Unlink'],
      defaultId: 0,
      cancelId: 0,
    })
    return choice.response === 1
  }
  // Each part of a long change is shown in full; Return, Esc and a window that goes away decide nothing.
  remote.confirmReachAtWindow = async (request, signal) => {
    if (window.isDestroyed() || signal.aborted) return undefined
    if (!window.isVisible() || window.isMinimized()) showPrimary()
    return confirmReach(request, async (message, reading) => {
      if (window.isDestroyed() || reading.aborted) return undefined
      const lending = request.lendingGrant === true
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', title: lending ? 'Confirm lending grant' : 'Confirm agent access', ...message, signal: reading,
        ...(lending ? {
          message: message.message.replace(/ is asking to change agent access(?= \(part \d+ of \d+\)$|$)/, ' would receive a lending grant'),
          buttons: message.buttons.map(button => button === 'Allow change' ? 'Issue grant' : button),
        } : {}),
      })
      return window.isDestroyed() || reading.aborted ? undefined : response
    }, signal)
  }
  remote.confirmRecoveryAtWindow = async (operation, scope, { name, fingerprint }, signal) => {
    if (window.isDestroyed() || signal.aborted) return false
    if (!window.isVisible() || window.isMinimized()) showPrimary()
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      title: 'Private knowledge recovery',
      message: operation === 'save' ? `Keep a recovery copy for ${name}?` : `Recover a Private key on ${name}?`,
      detail: operation === 'save'
        ? `This computer will keep an encrypted copy of the key for ${scope}. Linked computer fingerprint: ${fingerprint}.`
        : `This computer will encrypt the saved key for ${scope} to ${name}'s current verified identity. Compare fingerprint ${fingerprint} with that computer before continuing.`,
      buttons: ['Cancel', operation === 'save' ? 'Keep copy' : 'Recover key'],
      defaultId: 0,
      cancelId: 0,
      signal,
    })
    return response === 1 && !signal.aborted && !window.isDestroyed()
  }
  // Shared access changes left undecided while this window was closed wait for the person here.
  remote.askSharedAllowed()
  remote.askSharedReach()
  startLinks()
  void remote.start()
  // With the window open a person may be at this computer: an approval waits for them, as it always did.
  const stopWatching = ctx.chats.watching(() => !window.isDestroyed())
  const stopNotices = (): void => {
    stopApprovals()
    stopWork()
    stopClosed()
    stopLinkRequests()
    stopHeldLendingPatches()
    stopLendingNotices()
    stopWatching()
  }
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl === undefined) {
    // Loading the HTML can succeed even when the app cannot draw its first view.
    const confirmStartup = (event: Electron.IpcMainEvent, interactive: unknown): void => {
      if (event.sender !== window.webContents || !fromAppWindow(event)) return
      if (typeof interactive !== 'boolean') return
      if (!interactive && (!startHidden || openRequested || window.isVisible())) return
      ipcMain.removeListener('perkos:startup-rendered', confirmStartup)
      try { acknowledgeUpdateQuit = recordUpdateReady(dataDir, root, __PERKOS_COMMIT__) }
      catch (error) { crashes.record('warn', 'watchdog.failed', 'Could not confirm the updated app started', { message: String(error) }) }
    }
    ipcMain.on('perkos:startup-rendered', confirmStartup)
    window.once('closed', () => ipcMain.removeListener('perkos:startup-rendered', confirmStartup))
  }
  if (rendererUrl !== undefined) await window.loadURL(rendererUrl)
  else await window.loadFile(join(import.meta.dirname, '../renderer/index.html'))

  if (!app.isPackaged) {
    try {
      const top = await runUpdateCommand(root, 'git', ['rev-parse', '--show-toplevel'])
      const manifest = readJson(join(root, 'package.json'), {}) as { name?: string }
      if (top === root && manifest.name === 'perkos-runtime') {
        ctx.nodes.updateOrigin = await runUpdateCommand(root, 'git', ['remote', 'get-url', 'origin'])
        const releaseRepository = githubRepo(ctx.nodes.updateOrigin)?.toLowerCase()
        const readUpdateSettings = () => readJson(join(dataDir, 'auto-update.json'), {}) as { enabled?: boolean; batchMinutes?: number; updateWhenIdle?: boolean; waitingSince?: Record<string, number>; pendingWait?: PendingUpdateWait }
        const saved = readUpdateSettings()
        const nodeId = ctx.nodes.self().id
        const isSparkyChat = (chatId: string): boolean =>
          sparkyChatProject(chatId) !== undefined || chatId === sparkyOf(ctx.bots.list())?.id
        const updater = new AutoUpdate({
          port: remote.port,
          verifyRelease: commit => verifyUpdateTag(root, commit, join(dataDir, 'update-signers')),
          recoveryLog: join(dataDir, 'update-restart.log'),
          backupDatabase: commit => backupDatabase(ctx.db.database, dataDir, commit),
          root,
          version: __PERKOS_VERSION__,
          log: (event, data) => { ctx.log.write(event.endsWith('failed') ? 'error' : 'info', event, { data }); if (event === 'update.starts_allowed' || event === 'update.waiting') ctx.log.flush() },
          enabled: updateEnabled(saved.enabled, nodeId, ctx.projects.list()),
          ...(releaseRepository === undefined ? {} : { releaseRepository }),
          verifiedExternal: scheduledMainChecks(args => runUpdateCommand(root, 'git', args)),
          verifiedTree: commit => verifiedMergeTree(ctx, ctx.nodes.updateOrigin, commit, id =>
            ctx.nodes.sharingFrom(id)?.syncWrites !== false && (ownedListeners.get(ctx.root)?.peers().some(peer => peer.id === id && peer.key !== undefined)
              || (ctx.nodes.takesOplogCheckpointsFrom(id) && savedNodeLinks(dataDir).get(id)?.key != null))),
          confirmCommit: async commit => !window.isDestroyed() && (await dialog.showMessageBox(window, {
            type: 'warning',
            message: 'Install this commit from main?',
            detail: `PerkOS has no verified merge record for this commit. Installing it runs its build and may run dependency install scripts.\n\nCommit ${commit}`,
            buttons: ['Cancel', 'Install this commit'],
            defaultId: 0,
            cancelId: 0,
          })).response === 1 && ctx.brakes.stopped !== true,
          batchMinutes: saved.batchMinutes,
          updateWhenIdle: saved.updateWhenIdle,
          waitingSince: saved.waitingSince,
          saveWaitingSince: waitingSince => ctx.nodes.saveUpdateSettings({ waitingSince }),
          pendingWait: saved.pendingWait,
          savePendingWait: pendingWait => ctx.nodes.saveUpdateSettings({ pendingWait }),
          freeBuilders: () => {
            const { limit, running, queued } = ctx.work.builderStatus()
            return Math.max(0, limit - running - queued)
          },
          relaunched: restart.hidden !== undefined || restart.relaunched === true,
          blockingRuns: () => [
            ...ctx.work.updateBlockers(),
            ...ctx.live.list().filter(turn => !isSparkyChat(turn.chatId)).map(turn => 'chat ' + turn.chatId),
          ],
          checkingMerges: () => ctx.work.checkingMerges(),
          canTakeGap: () => ctx.work.canTakeUpdateGap() && !ctx.live.list().some(turn => !isSparkyChat(turn.chatId)),
          busy: () => ctx.work.computerBusy(true) || ctx.live.list().some(turn => !isSparkyChat(turn.chatId)),
          sparkyInUse: () => drafts.hasText || ctx.chats.answeringIn(isSparkyChat),
          confirmSparkyRestart: async () => (await dialog.showMessageBox(window, {
            type: 'question',
            message: 'Restart for the update while Sparky’s chat is in use?',
            detail: 'Your drafts will be restored after the restart. Any answer in progress will stop.',
            buttons: ['Keep waiting', 'Restart now'],
            defaultId: 0,
            cancelId: 0,
          })).response === 1,
          changed: () => ctx.nodes.publishVersion(),
          relaunch: async report => {
            try {
              ctx.work.saveUpdateRelaunch(report)
              writeJson(restartFile, { hidden: !window.isVisible() })
              await restartAfterUpdate(app, root, dataDir, shutdownBuiltinEngines, process.env, () => { watchdog.stop(); noteStopping(ctx, 'update') })
            } catch (error) {
              ctx.work.saveUpdateRelaunch()
              throw error
            }
          },
        })
        ctx.nodes.updater = updater
        Object.assign(updater.status, ctx.nodes.version)
        ctx.nodes.version = updater.status
        const stopWatchingMerger = ctx.on('projects/changed', projects => {
          const enabled = updateEnabled(readUpdateSettings().enabled, nodeId, projects)
          if (enabled !== updater.status.keepLatest) updater.setEnabled(enabled)
        })
        // The emergency stop holds updates too.
        const check = (): void => { if (ctx.brakes.stopped !== true) void updater.check() }
        const timer = setInterval(check, 5 * 60_000)
        const initial = setTimeout(check, 120_000)
        const waiting = setInterval(() => {
          if (updater.status.updatingTo !== undefined && !updater.applying && ctx.brakes.stopped !== true) void updater.check(true)
        }, 1_000)
        const workFinished = (): void => {
          if (ctx.brakes.stopped !== true) void updater.workFinished(() => ctx.brakes.stopped !== true)
        }
        const stopWorkFinished = ctx.on('work/finished', workFinished)
        const stopCheckFinished = checkLine.onFinished(workFinished)
        const stopTurnFinished = ctx.on('turn/event', event => {
          if (event.type === 'turn/done' || event.type === 'turn/error') queueMicrotask(workFinished)
        })
        ctx.effect(() => () => {
          stopWatchingMerger()
          stopWorkFinished()
          stopCheckFinished()
          stopTurnFinished()
          clearInterval(timer)
          clearTimeout(initial)
          clearInterval(waiting)
        })
      }
    } catch (error) { ctx.log.write('error', 'update.step_failed', { msg: 'Update initialization failed', data: error }) }
  }
  ctx.nodes.publishVersion()

  // The menu bar and the icon's menu lead to the same places in the window.
  const go = (place: MenuPlace): void => {
    showPrimary()
    window.webContents.send('perkos:go', place)
  }
  // About says this app's own name and version, not those of the bundle it runs from.
  const about = {
    applicationName: MENU_NAME, applicationVersion: __PERKOS_VERSION__, version: __PERKOS_COMMIT__,
    credits: ['Trademarks', ...Object.values(themeNotices).flat()].join('\n\n'),
  }
  app.setAboutPanelOptions(about)
  const showAbout = async (focused: BrowserWindow | undefined): Promise<void> => {
    let notices: readonly string[] = []
    const owner = focused && !focused.isDestroyed() ? windows.of(focused.webContents) : undefined
    if (owner && owner.webContents.getURL().split('#')[0] === pageForWindow(owner)) {
      try {
        const header: unknown = await owner.webContents.executeJavaScript(`(() => {
          const header = window.perkosTheme?.getActiveTemplate()?.networkHeader
          return header && { name: header.name, notices: header.notices }
        })()`)
        if (header && typeof header === 'object' && 'name' in header && typeof header.name === 'string' &&
          'notices' in header && Array.isArray(header.notices) && header.notices.every(notice => typeof notice === 'string')) {
          notices = networkNotices({ name: header.name, notices: header.notices })
        }
      } catch {
        // A window can close or reload while About is opening.
      }
    }
    app.setAboutPanelOptions({
      ...about,
      credits: ['Trademarks', ...new Set([...Object.values(themeNotices).flat(), ...notices])].join('\n\n'),
    })
    app.showAboutPanel()
  }
  const menu = applicationMenu(process.platform, go, openWindow)
  const appMenu = menu[0]
  if (process.platform === 'darwin' && Array.isArray(appMenu?.submenu)) {
    appMenu.submenu = appMenu.submenu.map(item => item.role === 'about'
      ? { label: item.label ?? `About ${MENU_NAME}`, click: () => void showAbout(BrowserWindow.getFocusedWindow() ?? primaryWindow) }
      : item)
  }
  let lastReachLinks: string | undefined
  const refreshReachMenu = (): void => {
    const links = remote.agentReachLinks()
    const key = JSON.stringify(links)
    if (lastReachLinks === key) return
    const computers: Electron.MenuItemConstructorOptions = {
      label: 'Linked Computers',
      submenu: links.length === 0 ? [{ label: 'No active incoming links', enabled: false }] : links.map(link => ({
        label: link.name,
        submenu: [{
          label: 'May change agent access and instructions without asking',
          type: 'checkbox',
          checked: link.delegated,
          click: item => {
            try {
              remote.setLinkReach(link.id, item.checked)
            } catch (error) {
              item.checked = link.delegated
              dialog.showErrorBox('Could not change link permission', error instanceof Error ? error.message : String(error))
            }
          },
        }],
      })),
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate([...menu.slice(0, -1), computers, ...menu.slice(-1)]))
    lastReachLinks = key
  }
  refreshReachMenu()
  const stopReachMenu = ctx.on('remote/changed', refreshReachMenu)

  keepRunning(window, {
    icon,
    places: trayPlaces(go),
    count: () => ctx.work.states().length,
    subscribe: update => ctx.on('work/changed', update),
    failed: error => ctx.get('log')?.error('app.lifecycle', 'lifecycle.ts finish', error),
    stopping: () => { watchdog.stop(); ctx.nodes.updater?.beginQuit() },
    stopServer: shutdownBuiltinEngines,
    stopped: () => { stoppedCleanly = true },
    dispose: async () => {
      noteStopping(ctx, 'quit')
      if (ctx.brakes.stopped !== true) await ctx.nodes.updater?.applyOnQuit()
      stopNotices()
      stopReachMenu()
      stopSpeech()
      disconnect()
      await remote.dispose()
      await ctx.fiber.dispose()
    },
  })
}

void main().catch(async error => {
  console.error('PerkOS Runtime could not start:', error)
  // Journalled and flushed (when the journal is up) before the exit, which skips the core's own dispose.
  recordStartFailure(startKeeper, error)
  try {
    await shutdownBuiltinEngines()
  } finally {
    app.exit(1)
  }
})
