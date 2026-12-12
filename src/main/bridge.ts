import { DISMISS_BUILD_STOP, EXACT_BUILD_STOP_RECEIPT, PENDING_BUILD_STOP, RECOVER_BUILD_STOP, REQUEST_BUILD_STOP, STOP_EXACT_BUILD } from '../shared/build-stop'
/**
 * The window's transport: the API in `api.ts` over Electron IPC, and core
 * events on one channel.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { app, type BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron'
import { agentClients, agentInvitationPrompt, type AgentClient, type AgentPermission } from '../shared/agent-setup'
import { LOCAL_INFERENCE_RESERVATION_CHANGED, type CoreEvent } from '../shared/contract'
import { FOLDER_DELIVERY_FILE } from '../shared/folder-delivery'
import { REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, REVIEW_CRITERION_DIFF } from '../shared/review-criterion-evidence'
import { DISCARD_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, REQUEST_REVIEW_AGAIN, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT } from '../shared/review'
import { createApi, NOT_FROM_A_DEVICE, REGISTERED_WINDOW_START, type Handler } from './api'
import { nativeWindowVisible, type AppWindows } from './app-windows'
import { desktopNodeLoad } from './desktop-node-load'
import { provisionCloudReservationKey } from './core/kernel-cloud-profile'
import { PRIVATE_EXIT_WARNING } from './core/knowledge-keys'
import { countWindowEvent, timed } from './core/perf'
import { field } from './core/json'
import { forwardEvents } from './events'
import { showNotice } from './notify'
import type { RemoteAccess } from './remote'
import { agentLaunch } from './agent-launch'
import { agentPreviewBrowsers, ArtifactPreview } from './artifact-preview'
import { LocalInference } from './local-inference'
import { inferenceReceiptExport } from './inference-receipt'
import { LinkedInferenceClient } from './core/linked-inference-client'

async function writePrivateExport(path: string, contents: string | AsyncIterable<string>): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT, 0o600)
  try {
    await file.chmod(0o600)
    await file.truncate()
    await file.writeFile(contents)
  } finally {
    await file.close()
  }
}

export const EVENT_CHANNEL = 'perkos:event'

/**
 * Wire the IPC handlers and the event channel for the app's windows.
 * @param ctx - the core context.
 * @param window - the first window and fallback dialog owner.
 * @param remote - remote access, which this computer's window manages.
 * @param windows - the registered windows, when multiple windows are enabled.
 * @param openWindow - opens a desktop window for a project.
 * @returns a disposer that removes the handlers.
 */
export function connectBridge(ctx: Context, window: BrowserWindow, remote?: RemoteAccess, windows?: AppWindows, openWindow?: (projectId: string) => void): () => void {
  const callerWindow = new AsyncLocalStorage<BrowserWindow>()
  const dialogWindow = (): BrowserWindow => callerWindow.getStore() ?? window
  let preview: ArtifactPreview | undefined
  const browsers = agentPreviewBrowsers()
  const dataDir = ctx.get('db')?.dataDir
  const inferenceReceipt = dataDir === undefined ? undefined : join(dataDir, 'inference-receipt.json')
  const notifyInferenceReservation = () => {
    for (const target of windows?.all() ?? [window]) {
      try {
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) target.webContents.send(LOCAL_INFERENCE_RESERVATION_CHANGED)
      } catch { /* A window can close before receiving the reservation change. */ }
    }
  }
  const inference = new LocalInference(async () => {
    const runtime = ctx.runtimes.get('builtin')
    const model = (await runtime?.status())?.defaultModel
    if (runtime?.route === undefined || !model) throw new Error('Choose an installed local model in Settings.')
    return { model, route: () => runtime.route!(model),
      reservationRoute: runtime.reservationRoute === undefined ? undefined : () => runtime.reservationRoute!(model) }
  }, inferenceReceipt, error => ctx.get('log')?.error('io.step', 'Could not save local inference usage', error, { expected: true }), notifyInferenceReservation)
  const linkedInference = new LinkedInferenceClient(ctx)
  const stopLinkedWork = ctx.get('work')?.bindLinkedInference?.(linkedInference)
  const stopLinkedProvider = remote?.configureLinkedInference(inference, async (peer, binding, offer, signal) => {
    signal.throwIfAborted()
    const owner = windows?.all().find(candidate => candidate.isFocused()) ?? windows?.all()[0] ?? window
    if (owner.isDestroyed()) return false
    const { response } = await dialog.showMessageBox(owner, {
      type: 'question',
      message: 'Reserve this model for a linked Desk?',
      detail: [
        `Computer ${peer.name} · ${peer.fingerprint}`,
        `Model ${JSON.stringify(offer.model)}`,
        `Desk ${binding.projectId} · Build seat ${binding.seatId} · Agent ${binding.agentId}`,
        `Up to ${offer.maxOutputTokens} output tokens per request.`,
        `Ends by ${new Date(offer.expiresAt).toLocaleTimeString()}.`,
      ].join('\n'),
      buttons: ['Cancel', 'Reserve 1 request', `Reserve ${offer.requestsLeft} requests`], defaultId: 0, cancelId: 0, signal,
    })
    if (signal.aborted || owner.isDestroyed()) return false
    return response === 1 ? 1 : response === 2 ? offer.requestsLeft : false
  })
  const refreshLinkedInference = () => linkedInference.revalidate()
  const stopLinkedWatch = [
    ctx.on('projects/changed', refreshLinkedInference), ctx.on('bots/changed', refreshLinkedInference),
    ctx.on('nodes/changed', refreshLinkedInference), ctx.on('board/changed', refreshLinkedInference),
  ]
  const linkedDeskId = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.length > 128) throw new Error('Choose a Desk.')
    return value
  }
  const currentInferenceReceipt = () => {
    const usage = inference.reservationUsage()
    return usage === null ? null : inferenceReceiptExport(usage)
  }
  const requireInferenceReceipt = (sha256: unknown) => {
    const current = currentInferenceReceipt()
    if (current === null || current.sha256 !== sha256) {
      throw new Error('The receipt changed. Refresh reservation usage before exporting.')
    }
    return current
  }
  const engine = ctx.get('engine')
  if (engine !== undefined) engine.projectBrowser = browsers.create
  let provisioningCloudKey = false
  const api = createApi(ctx, {
    local: true,
    confirmUpdateRelease: async (release, computers) => (await dialog.showMessageBox(dialogWindow(), {
      type: 'warning',
      message: 'Approve this Runtime update?',
      detail: `Repository ${release.repository}\nCommit ${release.commit}\nComputers ${computers.join(', ')}\n\nThe selected computers will build this exact commit, which can run dependency install scripts. Each restarts when its work is finished.`,
      buttons: ['Cancel', 'Approve update'], defaultId: 0, cancelId: 0,
    })).response === 1,
    confirmCloudTransferPreview: async preview => (await dialog.showMessageBox(dialogWindow(), {
      type: 'question',
      message: 'Record this Cloud transfer intent locally?',
      detail: [
        JSON.stringify(preview.projectName) + ' · ' + preview.account.chain + ' · ' + preview.account.wallet,
        JSON.stringify(preview.metadata, null, 2),
        'Intent key ' + preview.key,
        'This saves a local receipt. Cloud transfer requires a separate flow.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Record intent'], defaultId: 0, cancelId: 0,
    })).response === 1,
    confirmCloudTransferReservation: async details => (await dialog.showMessageBox(dialogWindow(), {
      type: 'warning',
      message: 'Close the source to new work and reserve the Cloud destination?',
      detail: [
        JSON.stringify(details.projectName) + ' · ' + details.account.chain + ' · ' + details.account.wallet,
        'Source ' + details.sourceOrigin + '\nDestination ' + details.destinationOrigin,
        JSON.stringify(details.intent, null, 2),
        'The destination will stay pending import. The source may stop accepting work even if the connection drops.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Reserve destination'], defaultId: 0, cancelId: 0,
    })).response === 1,
    confirmCloudTransferTask: async details => (await dialog.showMessageBox(dialogWindow(), {
      type: 'question',
      message: 'Select this archived task for Cloud transfer?',
      detail: [
        JSON.stringify(details.projectName) + ' · ' + details.taskId + ' · Revision ' + details.taskRevision,
        'Source receipt ' + details.receipt.sourceReceiptId,
        'Cloud receipt ' + details.receipt.receiptId,
        'This saves the selection on this computer. Export requires separate approval.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Select task'], defaultId: 0, cancelId: 0,
    })).response === 1,
    provisionCloudReservationKey: async projectId => {
      if (provisioningCloudKey) return false
      const project = ctx.projects.project(projectId)
      if (!project) throw new Error('This project does not have a local Cloud enrollment.')
      const scope = { id: project.id, orgId: project.orgId }
      const owner = dialogWindow()
      provisioningCloudKey = true
      try {
        return await provisionCloudReservationKey(ctx.db.dataDir, ctx.secrets, ctx.account.cloudBrowserOrigin(), scope, {
          authorized: () => !owner.isDestroyed() && ctx.kernelExecution.view(projectId).cloudTransferPreview === true,
          pick: async () => {
            const result = await dialog.showOpenDialog(owner, {
              title: 'Choose the Cloud reservation key', properties: ['openFile'],
              filters: [{ name: 'Private key', extensions: ['pem', 'key'] }],
            })
            return result.canceled ? undefined : result.filePaths[0]
          },
          confirm: async (bindingId, origin, replacing) => (await dialog.showMessageBox(owner, {
            type: 'warning',
            message: replacing ? 'Replace this Cloud reservation key?' : 'Save this Cloud reservation key?',
            detail: ['Enrollment ' + bindingId, 'Issuer ' + origin, 'Restart Runtime to load this key.'].join('\n'),
            buttons: ['Cancel', replacing ? 'Replace key' : 'Save key'], defaultId: 0, cancelId: 0,
          })).response === 1,
        })
      } finally { provisioningCloudKey = false }
    },
    confirmPrivateKnowledge: async warning => (await dialog.showMessageBox(dialogWindow(), {
      type: 'warning', detail: warning,
      message: warning === PRIVATE_EXIT_WARNING ? 'Turn off Private for this knowledge scope?' : 'Make this knowledge scope Private?',
      buttons: ['Cancel', warning === PRIVATE_EXIT_WARNING ? 'Turn Off Private' : 'Make Private'], defaultId: 0, cancelId: 0,
    })).response === 1,
    confirmPrivateRecoveryIdentity: async () => (await dialog.showMessageBox(dialogWindow(), {
      type: 'warning',
      message: 'Replace this computer’s missing link keys?',
      detail: 'The old link keys could not be read. Before replacing them, check that the keychain is unlocked. Existing links may need to be approved again. Your encrypted notes and saved recovery copies stay in place.',
      buttons: ['Cancel', 'Replace missing keys'], defaultId: 0, cancelId: 0,
    })).response === 1,
    saveAudit: async (name, json) => {
      const picked = await dialog.showSaveDialog(dialogWindow(), { title: 'Export audit trail', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (picked.canceled || !picked.filePath) return false
      await writeFile(picked.filePath, json, { mode: 0o600 })
      return true
    },
    openLendingAudit: () => pickLendingAudit(dialogWindow()),
    pickDesk: async () => {
      const picked = await dialog.showOpenDialog(dialogWindow(), {
        title: 'Import a Desk', filters: [{ name: 'Desk JSON', extensions: ['json'] }], properties: ['openFile'],
      })
      return picked.canceled ? undefined : picked.filePaths[0]
    },
    saveDesk: async (name, json) => {
      const picked = await dialog.showSaveDialog(dialogWindow(), { title: 'Export as desk', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (picked.canceled || !picked.filePath) return false
      await writePrivateExport(picked.filePath, json)
      return true
    },
    saveLogs: async jsonl => {
      const picked = await dialog.showSaveDialog(dialogWindow(), {
        title: 'Export logs', defaultPath: 'perkos-logs.jsonl', filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
      })
      if (picked.canceled || !picked.filePath) return false
      await writePrivateExport(picked.filePath, jsonl)
      return true
    },
    saveReport: async (name, json) => {
      const picked = await dialog.showSaveDialog(dialogWindow(), { title: 'Save a report', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (picked.canceled || !picked.filePath) return false
      await writeFile(picked.filePath, json, { mode: 0o600 })
      return true
    },
    testNotice: () => showNotice(window, 'PerkOS test notice', 'System notices are working. Click to return to PerkOS.'),
    ...(openWindow === undefined ? {} : { openWindow }),
    ...(remote === undefined ? {} : { remote }),
    pickFolder: async (current, title) => {
      const picked = await dialog.showOpenDialog(dialogWindow(), {
        title: title ?? 'Choose the folder this agent works in',
        buttonLabel: 'Work here',
        properties: ['openDirectory', 'createDirectory'],
        ...(current === undefined ? {} : { defaultPath: current }),
      })
      return picked.canceled ? undefined : picked.filePaths[0]
    },
    openExternal: async url => shell.openExternal(url),
    // The file manager only: an editor that syncs the folder by itself would fight the app's own sync.
    openFolder: async path => {
      const problem = await shell.openPath(path)
      if (problem !== '') throw new Error(problem)
    },
  })
  const send = (event: CoreEvent): void => {
    if (windows !== undefined) {
      windows.send(EVENT_CHANNEL, event)
    } else {
      if (window.isDestroyed()) return
      window.webContents.send(EVENT_CHANNEL, event)
    }
    countWindowEvent(event)
  }
  const sampler = ctx.get('nodeLoad')
  const load = sampler === undefined ? undefined : desktopNodeLoad(
    receive => sampler.stream(api.handlers['nodes.call']!, receive),
    (target, event) => {
      target.webContents.send(EVENT_CHANNEL, event)
      countWindowEvent(event)
    },
  )
  const handlers: Record<string, Handler> = {
    ...api.handlers,
    'nodes.watchLoad': open => load === undefined ? false : load.watch(dialogWindow(), open),
    'inference.status': () => inference.status(),
    'inference.start': () => inference.start(),
    'inference.stop': () => inference.stop(),
    'inference.reservation': () => inference.reservation(),
    'inference.reservationUsage': currentInferenceReceipt,
    'inference.exportReservationUsage': async sha256 => {
      const snapshot = requireInferenceReceipt(sha256)
      const owner = dialogWindow()
      const picked = await dialog.showSaveDialog(owner, {
        title: 'Export reservation receipt',
        defaultPath: `perkos-inference-${snapshot.receipt.usage.id}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (picked.canceled || !picked.filePath || owner.isDestroyed()) return false
      requireInferenceReceipt(sha256)
      const staging = await mkdtemp(join(dirname(picked.filePath), '.perkos-inference-'))
      try {
        const file = join(staging, 'receipt.json')
        await writeFile(file, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
        await rename(file, picked.filePath)
      } finally { await rm(staging, { recursive: true, force: true }) }
      return true
    },
    'inference.reserve': () => inference.reserve(),
    'inference.revokeReservation': id => {
      if (typeof id !== 'string') throw new Error('Choose a reservation.')
      return inference.revokeReservation(id)
    },
    'inference.linkedDesk': id => linkedInference.view(linkedDeskId(id)),
    'inference.requestLinkedDesk': (id, seat, node) => {
      if (typeof seat !== 'string' || typeof node !== 'string') throw new Error('Choose a builder seat and a linked computer.')
      return linkedInference.request(linkedDeskId(id), seat, node)
    },
    'inference.checkLinkedDesk': id => linkedInference.check(linkedDeskId(id)),
    'inference.releaseLinkedDesk': id => linkedInference.release(linkedDeskId(id)),
    'inference.startLinkedDeskTask': async (id, taskId, selection) => {
      const projectId = linkedDeskId(id)
      if (typeof taskId !== 'string' || !taskId || taskId.length > 128) throw new Error('Choose a task.')
      if (typeof selection !== 'string' || !/^[a-f0-9]{64}$/.test(selection)) throw new Error('Select the task again for this reservation.')
      const work = ctx.get('work')
      if (typeof work?.startWithLinkedInference !== 'function') throw new Error('Task execution is unavailable.')
      await work.startWithLinkedInference(taskId, projectId, selection)
      return linkedInference.view(projectId)
    },
    'inference.test': protocol => {
      if (protocol !== 'chat' && protocol !== 'responses' && protocol !== 'messages') throw new Error('Choose a client API.')
      return inference.test(protocol)
    },
    'chats.preview': async botId => {
      if (typeof botId !== 'string' || ctx.bots.get(botId) === undefined) throw new Error('Choose an agent.')
      const folder = ctx.chats.folder(botId)
      if (folder === undefined) throw new Error('Choose a work folder first.')
      preview ??= new ArtifactPreview()
      await preview.open(dialogWindow(), folder, botId)
    },
    'chats.inspectImage': async (botId, question, fromPreview) => {
      if (typeof botId !== 'string') throw new Error('Choose an agent using PerkOS Local.')
      const bot = ctx.bots.get(botId)
      const runtime = bot?.runtime === 'builtin' ? ctx.runtimes.get(bot.runtime) : undefined
      if (bot === undefined || runtime?.inspectImage === undefined) throw new Error('Choose an agent using PerkOS Local.')
      if (typeof question !== 'string' || question.length > 1200) throw new Error('Ask a question up to 1,200 characters.')
      const owner = dialogWindow()
      const selected = fromPreview === true ? await preview?.capture(owner, botId, ctx.chats.folder(botId)) : await pickVisionImage(owner)
      if (selected === undefined || owner.isDestroyed()) {
        if (fromPreview === true && !owner.isDestroyed()) throw new Error('Open a preview in this agent chat first.')
        return undefined
      }
      let image = selected
      const { width, height } = image.getSize()
      if (Math.max(width, height) > 1440) image = image.resize(width >= height ? { width: 1440 } : { height: 1440 })
      const controller = new AbortController()
      const stop = (): void => controller.abort()
      if (owner.isDestroyed()) return undefined
      owner.once('closed', stop)
      try {
        return await runtime.inspectImage('', image.toPNG(), question.trim() || 'Describe what is visible in this image.', AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]))
      } finally { owner.removeListener('closed', stop) }
    },
    'mcp.copyInvitation': (client, permission, projectId) => {
      if (remote === undefined) throw new Error('The desktop app could not create an invitation.')
      if (typeof client !== 'string' || !Object.hasOwn(agentClients, client)) throw new Error('Choose an MCP client.')
      // pairAgent validates the permission and requires a real project for a work invitation.
      const invitation = remote.pairAgent(permission, projectId)
      const launch = agentLaunch(process.execPath, app.getAppPath(), remote.port)
      return clipboard.writeText(agentInvitationPrompt(launch, client as AgentClient, invitation, permission as AgentPermission))
    },
    'mcp.list': () => remote?.connectedAgents() ?? [],
    'windows.visible': () => nativeWindowVisible(dialogWindow()),
  }
  const exactActionWindowCalls = new Set<string>([
    STOP_EXACT_BUILD, EXACT_BUILD_STOP_RECEIPT, REQUEST_BUILD_STOP, PENDING_BUILD_STOP, RECOVER_BUILD_STOP, DISMISS_BUILD_STOP,
    REQUEST_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, DISCARD_REVIEW_AGAIN, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT,
  ])
  const protectedWindowCalls = new Set([...exactActionWindowCalls, 'remote.approveLink', 'remote.denyLink', 'remote.linkRequests', 'remote.invite', 'remote.currentInvitation', 'remote.cancelInvitation',
    'remote.lendingSeats', 'remote.lendingNotes', 'remote.saveLendingSeat', 'remote.lendingAudit', 'remote.exportLendingAudit', 'remote.reconcileLendingAudit',
    'remote.status', 'remote.inviteForLending', 'remote.issueLendingGrant', 'remote.endLendingGrant', 'remote.renewLink', 'lend.grant', 'tasks.returnedLendingChoices',
    'tasks.deskHandoffs', 'tasks.offerDeskHandoff', 'tasks.decideDeskHandoff', 'tasks.createDeskHandoffFollowUp', 'tasks.askDeskHandoffRecipient', 'tasks.previewLinkedDeskHandoff', 'tasks.sendLinkedDeskOffer', 'tasks.decideLinkedDeskOffer', 'tasks.prepareLinkedDeskFollowUp', 'tasks.getLinkedDeskOfferResult', 'tasks.linkedDeskOfferCheck', 'tasks.linkedDeskOfferFile', 'tasks.linkedDeskOfferDiff', 'tasks.linkedDeskOfferCapture',
    'desks.reusableProfiles', 'desks.profilePreview', 'desks.assignProfile', 'tasks.knowledgeEvidence', 'chats.knowledgeEvidence', 'desks.activationSummary', 'desks.updateFromFile',
    'projects.previewDeskExport', 'projects.saveDeskExport',
    'kernelExecution.cloudBoard', 'kernelExecution.startCloudBoard', 'kernelExecution.openCloudReviewPlan',
    'kernelExecution.view', 'kernelExecution.start', 'kernelExecution.follow', 'tasks.linkReviewCriterionEvidence', 'tasks.commentOnReview', REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK,
    'kernelExecution.previewCloudTransfer', 'kernelExecution.confirmCloudTransferPreview', 'kernelExecution.reserveCloudTransfer', 'kernelExecution.cancelCloudTransferApproval', 'kernelExecution.selectCloudTransferTask', 'kernelExecution.openCloudArchiveApproval', 'kernelExecution.loadCloudTransferArchive', 'kernelExecution.cloudStagingApproval', 'kernelExecution.provisionCloudReservationKey', 'windows.visible'])
  protectedWindowCalls.add(REVIEW_CRITERION_DIFF)
  protectedWindowCalls.add('nodes.watchLoad')
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`perkos:${name}`, async (event, ...args: unknown[]) => timed(`window.call.${name}`, () => {
      const ownsSender = () => windows === undefined
        ? event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
        : event.senderFrame != null && windows.owns(event.sender, event.senderFrame)
      const forwardsProtectedCall = name === 'nodes.call' && (args[1] === REVIEW_CRITERION_DIFF
        || args[1] === REVIEW_CRITERION_CAPTURE || args[1] === REVIEW_CRITERION_CHECK
        || (typeof args[1] === 'string' && exactActionWindowCalls.has(args[1]))
        || (args[1] === FOLDER_DELIVERY_FILE && Array.isArray(args[2]) && field(args[2][2], 'deskHandoff') !== undefined))
      if (forwardsProtectedCall || name === 'chats.preview' || name === 'chats.inspectImage' || name === 'windows.open' || name === 'logs.export' || name === 'projects.exportDesk' || name === 'desks.importFile' || name === 'diagnostics.report' || name === 'nodes.updateNow' || name === 'nodes.approveUpdateRelease' || name.startsWith('mcp.') || name.startsWith('inference.') || name.startsWith('support.') || protectedWindowCalls.has(name)) {
        if (!ownsSender()) throw new Error(NOT_FROM_A_DEVICE)
      }
      const values = name === 'tasks.start' ? [args[0], ownsSender() ? REGISTERED_WINDOW_START : undefined] : args
      if (windows === undefined) return handler(...values)
      return callerWindow.run(windows.of(event.sender) ?? window, () => handler(...values))
    }))
  }
  const stop = forwardEvents(ctx, send, { gatherForWindow: true })
  const stopKernelView = ctx.on('kernel-execution/view-changed', (projectId, cloudReview) => {
    const notice: CoreEvent = { type: 'kernel-execution/view-changed', projectId, ...(cloudReview && { cloudReview }) }
    for (const target of windows?.all() ?? [window]) {
      try {
        if (!target.isDestroyed() && !target.webContents.isDestroyed()) target.webContents.send(EVENT_CHANNEL, notice)
      } catch { /* A desktop window can close before an already saved change reaches it. */ }
    }
    countWindowEvent(notice)
  })
  return () => {
    preview?.close()
    browsers.dispose()
    for (const stopWatch of stopLinkedWatch) stopWatch()
    stopLinkedWork?.()
    linkedInference.dispose()
    stopLinkedProvider?.()
    inference.stop()
    if (engine?.projectBrowser === browsers.create) engine.projectBrowser = undefined
    load?.dispose()
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`perkos:${name}`)
    // Terminals belong to the window that opened them.
    api.dispose()
    stop()
    stopKernelView()
  }
}

async function pickLendingAudit(owner: BrowserWindow): Promise<unknown> {
  const picked = await dialog.showOpenDialog(owner, {
    title: 'Choose the other computer’s lending audit',
    properties: ['openFile'],
    filters: [{ name: 'Lending audit JSON', extensions: ['json'] }],
  })
  if (picked.canceled || owner.isDestroyed()) return undefined
  const selected = picked.filePaths[0]
  if (selected === undefined) return undefined
  const input = await open(selected, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Choose a lending audit JSON file up to 1 MiB.')
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await input.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('The lending audit file changed while it was being read.')
    try { return JSON.parse(bytes.subarray(0, offset).toString('utf8')) as unknown }
    catch { throw new Error('Choose a valid lending audit JSON file.') }
  } finally {
    await input.close()
  }
}

async function pickVisionImage(owner: BrowserWindow): Promise<Electron.NativeImage | undefined> {
  const picked = await dialog.showOpenDialog(owner, {
    title: 'Choose an image to inspect locally', properties: ['openFile'],
    filters: [{ name: 'PNG images', extensions: ['png'] }],
  })
  const file = picked.filePaths[0]
  if (picked.canceled || file === undefined || owner.isDestroyed()) return undefined
  const input = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  let image: Electron.NativeImage
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size > 12 * 1024 * 1024) throw new Error('Choose a PNG up to 12 MB.')
    // Reading at most the size checked above also bounds a file that grows while we read it.
    const bytes = Buffer.alloc(info.size)
    const { bytesRead } = await input.read(bytes, 0, bytes.length, 0)
    if (bytesRead < 24 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || bytes.toString('ascii', 12, 16) !== 'IHDR') {
      throw new Error('Choose a PNG image.')
    }
    const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20)
    if (pixels < 1 || pixels > 16_000_000) throw new Error('Choose a PNG up to 16 megapixels.')
    image = nativeImage.createFromBuffer(bytes.subarray(0, bytesRead))
  } finally { await input.close() }
  if (image.isEmpty()) throw new Error('PerkOS could not read that PNG.')
  return image
}
