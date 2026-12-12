import { watchDigest } from '../digest'
import { watchMilestones } from '../milestones'
import { watchNoticeWebhook } from '../notices'
import { RemoteAccess, type RemoteOptions } from '../remote'
/**
 * Builds the core: one Cordis context with the core services, then the
 * built-in plugins in a fixed order. Person-installed plugins and settings
 * will load after the built-ins so they win.
 */
import { X509Certificate } from 'node:crypto'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as runtimeBuiltin from '../plugins/runtime-builtin'
import * as runtimeFree from '../plugins/runtime-free'
import * as runtimeSubscriptions from '../plugins/runtime-subscriptions'
import * as runtimeOllama from '../plugins/runtime-ollama'
import * as runtimeSession from '../plugins/runtime-session'
import { Desks } from '../plugins/desks'
import * as nodeLoad from '../plugins/node-load'
import * as router from '../plugins/router'
import { withheldNote } from './agent-env'
import { setHostFolder } from './git'
import { sweepMergeTemps, workTempRoot } from './run-temp'
import { Bots } from './bots'
import { Chats } from './chats'
import { Checks } from './checks'
import { loadCheckSlots } from './check-line'
import { Connections } from './connections'
import { Engine } from './engine'
import { Home } from './home'
import { Orgs } from './orgs'
import { ProfileService } from './profile'
import { ProjectChat } from './project-chat'
import { SparkyDesk } from './sparky-desk'
import { watchRequests } from './sparky-requests'
import { Projects } from './projects'
import { KernelExecution } from './kernel-execution'
import { CloudBoardAccountCredentials } from './kernel-cloud-account-credentials'
import { createCloudActivationGrantClient, createCloudArchiveExportGrantClient, createCloudMaterializationGrantClient, createCloudReservationGrantClient, createCloudStagingGrantClient } from './kernel-cloud-grant'
import { createCloudActivationBrowser, createCloudMaterializationBrowser, createCloudStagingBrowser } from './kernel-cloud-staging'
import { readCloudBoardEnrollment, readCloudReservationEnrollment, type CloudBoardEnrollmentLoader } from './kernel-cloud-profile'
import { Work } from './work'
import { Runtimes } from './runtimes'
import { type SecretBox, Secrets } from './secrets'
import { Terminals } from './terminals'
import { Usage } from './usage'
import { LiveTurns } from './live'
import { Knowledge } from './knowledge'
import { KnowledgeSync } from './knowledge-sync'
import { Db } from './db'
import { Nodes } from './nodes'
import { Oplog } from './oplog'
import { OplogSync } from './oplog-sync'
import { Coordinator } from './coordinator'
import { Brakes } from './brakes'
import { Repair } from './repair'
import { watchLessons } from './lessons'
import { Health } from './health'
import { Housekeeping } from './housekeeping'
import { linkGrants, sharesLog } from '../link-permission'
import { Stats, type StatsWorker } from './stats'
import { Plans } from './plan'
import { Roster } from './roster'
import { Account, DEFAULT_ACCOUNT_ISSUER } from './account'
import { createCloudBrowserApproval, type CloudBrowserApproval } from './kernel-cloud-browser-approval'
import { Log } from './log'
import { journalPerformance } from './perf'
import type { ListenerMailProvider } from './listener-mail'
import { Listeners, ListenerScheduler } from './listeners'
import { ListenerWebhook } from './listener-webhook'
import { watchRoutines } from './routines'
import { watchOutsideWaits } from './outside-waits'
import { recoverUpdate } from './update-restore'
import { BEAT_MS, beatRun, endRun, startRun } from './run-marker'

type CloudGrantIssuer = Parameters<typeof createCloudReservationGrantClient>[0]

export interface CoreOptions {
  statsWorker?: StatsWorker
  /** Supplied by a compatible provider with pre-provisioned inbox credentials. */
  mailProvider?: ListenerMailProvider
  /** A desktop host supplies its enrolled transport and its separate source of human approval. */
  cloudReservationEnrollment?: { destinationCertificate: string } & (
    | { issuer: CloudGrantIssuer; browserApproval?: never }
    | { issuer: Omit<Extract<CloudGrantIssuer, { mode: 'approval-handle' }>, 'mode' | 'resolveApprovalHandle'>
      browserApproval: Omit<CloudBrowserApproval, 'request'> & { request?: CloudBrowserApproval['request'] } }
  )
  /** Folder for bots, chats and settings. */
  dataDir: string
  /** The standalone server has no local window for desktop-only decisions. */
  headless?: boolean
  appLoad?: ((cores: number) => nodeLoad.AppLoad) | undefined
  windowState?: (() => nodeLoad.RuntimeWindowState) | undefined
  electronMetrics?: (() => nodeLoad.ElectronMetrics) | undefined
  /** Enable the built-in computer load monitor. Defaults to true. */
  nodeLoad?: boolean
  /** Enable the built-in router. Defaults to true. */
  router?: boolean
  /** Encrypts keys with the system keychain. */
  box: SecretBox
  /** The person's name until they set one, such as the computer account's name. */
  defaultName: string | (() => string)
  /** Opens a web page in the person's browser. */
  openUrl?: (url: string) => void
  /** The knowledge folder; `<dataDir>/knowledge` when absent, so each node keeps its own. */
  knowledgeDir?: string
  linksReady?: Promise<void>
  remote: Omit<RemoteOptions, 'dataDir'>
  /** The build that runs, said in the start line. */
  build?: { version: string; commit: string; date?: string }
  /** The clock, for tests. */
  now?: () => number
}

const runs = new WeakMap<Context, { dataDir: string; bootId: string; startedAt: number; now: () => number }>()

/**
 * Once at the start: `app.started` with the build that runs and how the last run ended. A running marker is
 * written now and removed at a clean stop, so a marker found here means the last run did not stop cleanly.
 */
export function noteStarted(ctx: Context, options: Pick<CoreOptions, 'dataDir' | 'build' | 'now'>): void {
  const now = options.now ?? Date.now
  const startedAt = now()
  const run = startRun(options.dataDir, startedAt)
  runs.set(ctx, { dataDir: options.dataDir, bootId: run.bootId, startedAt, now })
  ctx.get('log')?.write('info', 'app.started', { data: { version: options.build?.version ?? 'unknown', commit: options.build?.commit ?? 'unknown', pid: process.pid, bootId: run.bootId, previousExit: run.previousExit, previousUptimeMs: run.previousUptimeMs } })
  ctx.get('log')?.flush()
  const beat = setInterval(() => beatRun(options.dataDir, run.bootId, startedAt), BEAT_MS)
  beat.unref()
  ctx.effect(() => () => clearInterval(beat))
}

/**
 * Say, before any exit, why the app stops: `app.stopping`, flushed to disk, and the running marker removed so the
 * next start reads a clean stop. Call it before the exit, and again is harmless.
 * @param reason - quit, update (the restart after an update) or window-closed.
 */
export function noteStopping(ctx: Context, reason: 'quit' | 'update' | 'window-closed'): void {
  try {
    const run = runs.get(ctx)
    ctx.get('log')?.write('info', 'app.stopping', { data: { reason, bootId: run?.bootId ?? null, uptimeMs: run === undefined ? null : Math.max(0, run.now() - run.startedAt) } })
    ctx.get('log')?.flush()
    if (run !== undefined) endRun(run.dataDir, run.startedAt, run.now())
  } catch { /* Stopping goes on. */ }
}

/**
 * Start the core.
 * @param options - where data lives and how keys are encrypted.
 * @returns the root context and its remote server.
 */
export async function startCore(options: CoreOptions): Promise<{ ctx: Context; remote: RemoteAccess }> {
  const ctx = new Context()
  // Capture link replay and milestone changes even while the services are starting.
  const remote = new RemoteAccess(ctx, { ...options.remote, dataDir: options.dataDir })
  await ctx.plugin(Log, { dataDir: options.dataDir })
  ctx.effect(() => journalPerformance(ctx.log))
  await sweepMergeTemps(ctx.log)
  await ctx.plugin(Runtimes)
  await ctx.plugin(ProfileService, { dataDir: options.dataDir, defaultName: options.defaultName })
  await ctx.plugin(Secrets, { dataDir: options.dataDir, box: options.box })
  // The person's PerkOS account, when they sign in. The app works the same without one.
  // PERKOS_ACCOUNT_ISSUER points the sign-in at another service, such as one running on this computer for a trial.
  const issuer = process.env['PERKOS_ACCOUNT_ISSUER']?.trim().replace(/\/+$/, '') || undefined
  const signIn = URL.parse(process.env['PERKOS_ACCOUNT_AUTHORIZE_URL']?.trim() ?? '')
  const authorizeUrl = issuer && issuer !== DEFAULT_ACCOUNT_ISSUER && signIn?.protocol === 'https:' &&
    !signIn.username && !signIn.password ? signIn.href : undefined
  await ctx.plugin(Account, { dataDir: options.dataDir, openUrl: options.openUrl, issuer, authorizeUrl })
  await ctx.plugin(Nodes, { dataDir: options.dataDir, linksReady: options.linksReady })
  if (options.build !== undefined) {
    const { version, commit, date } = options.build
    ctx.nodes.version = { version, versionCommit: commit, ...(date === undefined ? {} : { versionDate: date }) }
  }
  // The host's own git folders go in the app's data, not in the temporary folder every program of the person shares.
  setHostFolder(join(options.dataDir, 'host-git'))
  ctx.log.write('info', 'node.online')
  noteStarted(ctx, options)
  // Said once, by name: when a command of a project misses a variable it used to find, this is where to look.
  const withheld = withheldNote()
  if (withheld !== undefined) ctx.log.write('info', 'agents.environment', { msg: withheld.msg, data: { names: withheld.names } })
  ctx.effect(() => () => { ctx.log.write('info', 'node.offline'); ctx.log.flush() })
  // Shared data, before the projects whose boards live in it.
  await ctx.plugin(Db, { dataDir: options.dataDir })
  loadCheckSlots(options.dataDir)
  await ctx.plugin(Oplog)
  await recoverUpdate(ctx, options.dataDir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Connections, { dataDir: options.dataDir })
  await ctx.plugin(Orgs, { dataDir: options.dataDir })
  await ctx.plugin(Bots, { dataDir: options.dataDir })
  await ctx.plugin(Usage, { dataDir: options.dataDir })
  await ctx.plugin(Engine, { dataDir: options.dataDir })
  await ctx.plugin(Terminals)
  await ctx.plugin(LiveTurns)
  await ctx.plugin(Chats, { dataDir: options.dataDir })
  await ctx.plugin(Projects, { dataDir: options.dataDir })
  let cloudReservation: ConstructorParameters<typeof KernelExecution>[1]['cloudReservation']
  try {
    const enrollment: CoreOptions['cloudReservationEnrollment'] = options.headless ? undefined : options.cloudReservationEnrollment
      ?? (options.openUrl ? await readCloudReservationEnrollment(options.dataDir, ctx.secrets, ctx.account.cloudBrowserOrigin()) : undefined)
    if (enrollment) {
      const { destinationCertificate } = enrollment
      let issuer: CloudGrantIssuer
      if (enrollment.browserApproval === undefined) {
        issuer = enrollment.issuer
      } else {
        if (!options.openUrl) throw new Error('Cloud browser approval requires a desktop browser.')
        const browser = enrollment.browserApproval
        const request: CloudBrowserApproval['request'] = browser.request
          ?? (({ action, body }, wallet, signal) => ctx.account.cloudBrowserReservation(action, wallet, body, signal))
        issuer = { ...enrollment.issuer, mode: 'approval-handle',
          resolveApprovalHandle: createCloudBrowserApproval({ ...browser, request }, enrollment.issuer.enrollment.bindingId, options.openUrl) }
      }
      cloudReservation = {
        destination: { origin: issuer.enrollment.destinationOrigin, certificate: new X509Certificate(destinationCertificate).toString() },
        deviceIdentity: { cert: issuer.cert, key: issuer.key },
        requestGrant: createCloudReservationGrantClient(issuer),
        ...(issuer.mode === 'approval-handle' && { requestArchiveGrant: createCloudArchiveExportGrantClient(issuer) }),
        ...(enrollment.browserApproval && options.openUrl && { archiveApproval: {
          open: options.openUrl,
          request: ({ intent, accountId, subject }, signal) => ctx.account.cloudArchivedExportApproval(
            { bindingId: issuer.enrollment.bindingId, intentKey: intent.intentKey, ...subject }, accountId, signal),
        } }),
        ...(issuer.mode === 'approval-handle' && options.openUrl && {
          requestActivationGrant: createCloudActivationGrantClient(issuer),
          openActivationApproval: createCloudActivationBrowser(ctx.account.cloudBrowserOrigin(), issuer.enrollment.bindingId,
            (wallet, body, signal) => ctx.account.cloudActivationLink(wallet, body, signal), options.openUrl),
          requestMaterializationGrant: createCloudMaterializationGrantClient(issuer),
          openMaterializationApproval: createCloudMaterializationBrowser(ctx.account.cloudBrowserOrigin(), issuer.enrollment.bindingId,
            (wallet, body, signal) => ctx.account.cloudMaterializationLink(wallet, body, signal), options.openUrl),
          stagingApproval: {
            open: createCloudStagingBrowser(ctx.account.cloudBrowserOrigin(), issuer.enrollment.bindingId,
              (wallet, body, signal) => ctx.account.cloudStagingLink(wallet, body, signal), options.openUrl),
            requestGrant: createCloudStagingGrantClient(issuer),
          },
        }),
      }
    }
  } catch { // Silent: Invalid enrollment must not stop the local app or disclose its keys in the log.
    ctx.log.write('warn', 'kernel.cloud_enrollment_invalid')
  }
  const loadCloudBoard: CloudBoardEnrollmentLoader | undefined = options.headless ? undefined : run =>
    readCloudBoardEnrollment(options.dataDir, ctx.secrets, run)
  const cloudBoard = await loadCloudBoard?.().catch(() => { // Silent: Local startup can proceed with a generic enrollment warning.
    ctx.log.write('warn', 'kernel.cloud_enrollment_invalid')
    return undefined
  })
  const cloudCredentials = cloudBoard?.approval && loadCloudBoard
    ? new CloudBoardAccountCredentials(ctx.account, ctx.secrets, loadCloudBoard) : undefined
  await ctx.plugin(KernelExecution, { dataDir: options.dataDir, cloudReservation, cloudBoard, loadCloudBoard, cloudCredentials })
  // Work can begin reconciling queued reviews while the other services load.
  if (options.nodeLoad !== false) await ctx.plugin(nodeLoad, {
    dataDir: options.dataDir, appLoad: options.appLoad, electronMetrics: options.electronMetrics, windowState: options.windowState,
  })
  await ctx.plugin(Work, { dataDir: options.dataDir, runtimeGraceMs: 90_000 })
  // Copies left by a closed app in the work folder's temporary folder, now that Work has chosen it.
  const workTemp = workTempRoot()
  if (workTemp !== undefined) await sweepMergeTemps(ctx.log, workTemp)
  ctx.get('nodeLoad')?.refreshDiskSoon()
  // Once a day, on an idle computer: leftover folders, dead worktrees, merged branches and old proof images.
  // Once a week, the database's free pages go back to the disk.
  const databaseIdle = (): boolean => !ctx.work.computerBusy() && ctx.live.list().length === 0
  ctx.provide('housekeeping')
  ctx.set('housekeeping', new Housekeeping({
    dataDir: options.dataDir,
    workFolder: ctx.work.workFolder,
    // A live chat, Sparky or seat turn counts too: its programs write their temporary files in the work folder.
    busy: () => ctx.work.computerBusy() || ctx.chats.answeringIn(() => true),
    repos: () => ctx.projects.list().flatMap(project => project.folder === undefined ? [] : [project.folder]),
    // A finished project's branches are left to its own cleanup, which waits for its grace period or the person's choice.
    keepBranch: (branch, repo) => ctx.projects.list().some(project =>
      (project.folder === repo && (project.cleanupFinishedTasks === false || ctx.projects.cleanupCompletion(project.id) !== undefined))
      || ctx.projects.board(project.id).some(task => task.branch === branch && task.status !== 'Done')),
    expiredProofImages: now => [...ctx.work.expiredProofImages(now)],
    keepProofImage: (id, now) => !ctx.work.expiredProofImages(now, id).has(id),
    tidy: (now, dryRun) => ctx.work.tidy(now, undefined, dryRun),
    // Compaction and the one-time rewrite of the file run on the main thread: only with no work and no live turn.
    compact: (now, dryRun) => ctx.oplog.compact(now, dryRun, (peer, scope) => {
      const grant = linkGrants.get(ctx.root)?.(peer)
      return grant === undefined || sharesLog(grant, scope)
    }, databaseIdle),
    // The weekly pass takes the same path as after a compaction, with its size and free-space limits.
    reclaim: current => ctx.oplog.reclaim(() => current() && databaseIdle()),
    knowledgeDir: () => ctx.get('knowledge')?.dir,
    // Sync keeps its folder beside the knowledge folder, which a server can place elsewhere.
    knowledgeSyncDir: () => ctx.get('knowledge')?.syncDir,
    log: (event, msg, data) => ctx.get('log')?.write('info', event, { msg, data }),
    diskChanged: () => ctx.get('nodeLoad')?.refreshDiskSoon(),
  }))
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  watchNoticeWebhook(ctx, options.dataDir)
  await ctx.plugin(ProjectChat)
  // Before the boards are first looked at: a milestone found as the app starts is news in the person's chat too.
  await ctx.plugin(SparkyDesk, { dataDir: options.dataDir, headless: options.headless ?? false })
  watchMilestones(ctx, options.dataDir)
  watchDigest(ctx, options.dataDir)
  await ctx.plugin(Repair)
  await ctx.plugin(Health, { dataDir: options.dataDir, incomingComputers: () => remote.incomingComputers() })
  await ctx.health.ready
  await ctx.plugin(Stats, { dataDir: options.dataDir, worker: options.statsWorker })
  await ctx.plugin(Plans)
  await ctx.plugin(Knowledge, { dir: options.knowledgeDir ?? join(options.dataDir, 'knowledge') })
  await ctx.plugin(KnowledgeSync)
  await ctx.plugin(OplogSync)
  await ctx.plugin(Listeners, {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.mailProvider === undefined ? {} : { mailProvider: options.mailProvider }),
  })
  await ctx.plugin(ListenerWebhook, { dataDir: options.dataDir, ...(options.now === undefined ? {} : { now: options.now }) })
  await ctx.listenerWebhook.ready
  await ctx.plugin(ListenerScheduler)
  // Built-in plugins, in this order: the built-in model first, so it heads the models in Settings.
  await ctx.plugin(runtimeBuiltin, { dataDir: options.dataDir })
  await ctx.plugin(runtimeOllama)
  await ctx.plugin(runtimeFree, {})
  await ctx.plugin(runtimeSubscriptions, { dataDir: options.dataDir, ...(options.openUrl === undefined ? {} : { openUrl: options.openUrl }) })
  await ctx.plugin(runtimeSession, { devices: () => remote.status().devices })
  await ctx.plugin(Desks, { dataDir: options.dataDir })
  if (options.router !== false) await ctx.plugin(router, { dataDir: options.dataDir })
  await ctx.plugin(Checks)
  await ctx.plugin(Home)
  watchLessons(ctx, options.dataDir)
  watchRoutines(ctx, options.now)
  watchOutsideWaits(ctx)
  watchRequests(ctx, options.dataDir)
  // The checks run while the welcome screen is up; the app does not wait for them.
  void ctx.checks.run()
  return { ctx, remote }
}
