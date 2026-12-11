import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  LendingAction, LendingBundlePayload, LendingDeskCalls, LendingGrant, LendingLimits, LendingOffer, LendingPatchPayload,
  LendingQuestion, LendingRequest, LinkRequest, LendingTaskEvent, LendingTaskRef, LendingTaskStatus,
} from '../../../shared/contract'
import { lendingLimits, lendingSandboxLimits, verifiesLendingGrant, type LendingGrants } from '../../core/lending-grant'
import type { NodeKey, PublicJwk } from '../../core/node-key'
import { readJson, writeJson } from '../../core/store'
import { makeTemp, removeRunTemp } from '../../core/run-temp'
import { encodedArtifactBytes, unpackLendingBundle, verifyLendingBundle } from './bundle'
import { lendingContentHash, lendingReceiptHash, lendingReceipts, sameLendingClaim, signLendingReceipt, verifiesLendingReceipt, type LendingReceipt, type LendingTaskJournalEvent } from './journal'
import { normalizeLendingPatch, type LendingPatch } from './patch'
import type { GuestCommands, LendingSandbox } from './sandbox'
import type { LendingSeats } from './seat'

export class DeskRefusal extends Error {}
export class LendingRouteUnavailable extends Error {
  static readonly reason = 'The approved model route does not support isolated lending execution.'
  constructor(message = LendingRouteUnavailable.reason) { super(message) }
}

type Work = { text: string; acceptance: string; notes?: string } &
  (LendingBundlePayload | Omit<LendingBundlePayload, 'bundle'> | { files: string[] })
type StoredPatch = LendingPatchPayload & { reason?: string }
type HeldNotice = [ref: LendingTaskRef, issuer: string, reason: string]
type Task = LendingTaskRef & {
  digest?: string
  cancelledThrough?: number
  work?: Work
  events: LendingTaskEvent[]
  question?: LendingQuestion & { answer?: string }
  result?: StoredPatch
  receiptRun?: Pick<LendingReceipt, 'startedAt' | 'endedAt' | 'bundleHash' | 'tokens' | 'minutes'>
  reviewPending?: true
  unsupportedRoute?: true
}
type SavedRequest = LendingRequest & { at: number; network: LinkRequest['network'] }
type SeatContext = ReturnType<LendingSeats['context']>
type TokenBudget = { remaining(): number; spend(tokens: number): void; beginGeneration(): (tokens: number, reported: boolean) => void }
type WorkHandler<T> = (guest: GuestCommands, context: SeatContext, task: Work, budget: TokenBudget) => Promise<T>
type RunOptions = {
  bundle?: { holder: string; issuerKey(): PublicJwk | undefined }
  prepare?(context: SeatContext): Promise<void> | void
}

const stateOf = (task: Task) => task.events[task.events.length - 1]!.state
const taskHistoryLimit = 1024
const active = (task: Task) => ['queued', 'running', 'waiting for an answer'].includes(stateOf(task))
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value)
const whole = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum

function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max
    || (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) : /[\p{Cc}\p{Cf}]/u.test(value))) {
    throw new DeskRefusal('Enter valid ' + field + '.')
  }
  return value
}

export function fitsLimits(limits: LendingLimits, ceiling: LendingLimits): boolean {
  return (Object.keys(ceiling) as Array<keyof LendingLimits>).every(field => limits[field] <= ceiling[field])
}

function submission(args: Record<string, unknown>, maxBytes: number): Work {
  const { files, bundleHash, bundleBytes, bundle } = args
  const details = {
    text: text(args.text, 'task text', 32_000, true),
    acceptance: text(args.acceptance, 'acceptance', 16_000, true),
    ...(args.notes === undefined || args.notes === '' ? {} : { notes: text(args.notes, 'notes', 16_000, true) }),
  }
  if (Array.isArray(files) && files.length > 0 && files.length <= 500
    && bundleHash === undefined && bundleBytes === undefined && bundle === undefined
    && files.every(path => typeof path === 'string' && path.length <= 512 && !/[:\\\p{Cc}\p{Cf}]/u.test(path)
      && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'))) {
    if (Buffer.byteLength(JSON.stringify(files)) > maxBytes) throw new DeskRefusal('The file list exceeds the grant’s bundle limit.')
    return { ...details, files }
  }
  if (files !== undefined || typeof bundleHash !== 'string' || !/^[a-f\d]{64}$/.test(bundleHash) || !whole(bundleBytes, 1)) {
    throw new DeskRefusal('Send a SHA-256 bundle hash and its size, or a list of project-relative files.')
  }
  if (bundleBytes > maxBytes) throw new DeskRefusal('The bundle exceeds the grant’s bundle limit.')
  if (bundle === undefined) return { ...details, bundleHash, bundleBytes }
  if (typeof bundle !== 'string' || bundle.length !== encodedArtifactBytes(bundleBytes)) {
    throw new DeskRefusal('The bundle does not match the submitted hash and size.')
  }
  const bytes = Buffer.from(bundle, 'base64')
  if (bytes.toString('base64') !== bundle) throw new DeskRefusal('Send the bundle as base64.')
  try { verifyLendingBundle(bytes, { bundleHash, bundleBytes }, maxBytes) }
  catch (error) { throw new DeskRefusal((error as Error).message) }
  return { ...details, bundleHash, bundleBytes, bundle }
}

export type TaskMethod = Exclude<keyof LendingDeskCalls, 'lend.offer' | 'lend.request'>

export class LendingDesk {
  onHeld?: (...patch: HeldNotice) => void
  private journal?: { key: () => NodeKey | undefined; report: (id: string, error: unknown) => void }

  constructor(private readonly dir: string, private readonly grants: LendingGrants, private readonly changed: () => void,
    private readonly seats?: LendingSeats, private readonly sandbox?: LendingSandbox) {}

  configureJournal(key: () => NodeKey | undefined, report: (id: string, error: unknown) => void): void {
    this.journal = { key, report }
    this.grants.configureJournal(key, report)
  }

  private audit(event: LendingTaskJournalEvent): void {
    if (this.journal === undefined) return
    try {
      const key = this.journal.key()
      if (key === undefined) throw new Error('The lending journal signing key is unavailable.')
      this.grants.recordTaskEvent(key, event, true)
    } catch (error) { this.journal.report(event.task.grantId, error) }
  }

  private receipt(grant: LendingGrant, ref: LendingTaskRef, task: Task): LendingReceipt | undefined {
    if (task.receiptRun === undefined || task.work !== undefined || task.result === undefined || task.result.reason !== undefined) return
    const saved = lendingReceipts(this.grants.journal(grant.id)).find(each => sameLendingClaim(each, ref))
    if (saved !== undefined) {
      if (!('outcome' in saved)) return saved
      const { outcome: _outcome, countersignature: _proof, ...receipt } = saved
      return receipt
    }
    const key = this.journal?.key()
    if (key === undefined) throw new Error('The lending receipt signing key is unavailable.')
    const receipt = signLendingReceipt(key, grant, { ...ref, ...task.receiptRun, modelRoute: grant.seat.modelRoute,
      patchHash: lendingContentHash(Buffer.from(task.result.patch, 'base64')) })
    this.grants.recordReceipt(key, receipt, false)
    return receipt
  }

  /** After Docker has reaped the old containers, retire any task interrupted while running. */
  recover(): void {
    for (const { direction, grant } of this.grants.list()) {
      if (direction !== 'lent' || this.sandbox?.running(grant.id)) continue
      const tasks = this.tasks(grant.id)
      for (const task of tasks) {
        if (active(task) && task.events.some(event => event.state === 'running')) {
          task.events.push({ state: 'failed', at: Date.now() })
          delete task.work
          this.save(tasks, task)
        }
      }
    }
  }

  stopEndedGrants(): void {
    for (const { direction, grant, endedAt } of this.grants.list()) {
      if (direction === 'lent' && endedAt !== undefined) this.sandbox?.cancel(grant.id)
    }
  }

  queuedBundles(): Array<{ ref: LendingTaskRef; holder: string; issuer: string }> {
    const now = Date.now()
    return this.grants.list().flatMap(({ direction, grant, endedAt }) => {
      if (direction !== 'lent' || endedAt !== undefined || grant.limits.until <= now) return []
      return this.tasks(grant.id).flatMap(task => {
        if (stateOf(task) !== 'queued' || task.work === undefined || !('bundle' in task.work)) return []
        const { taskId, counter } = task
        return [{ ref: { grantId: grant.id, taskId, counter }, holder: grant.holder, issuer: grant.issuer }]
      })
    })
  }

  /** A trusted runner uses guest commands for all task code. Bundle tasks get a fresh checkout. */
  async run<T>(ref: LendingTaskRef, issuer: string, checkout: string | undefined, work: WorkHandler<T>, options?: RunOptions): Promise<T> {
    const bundleClaim = options?.bundle
    const record = this.grants.list().find(each => each.direction === 'lent' && each.grant.id === ref.grantId
      && each.grant.issuer === issuer && (bundleClaim === undefined || each.grant.holder === bundleClaim.holder))
    if (record === undefined) throw new DeskRefusal('This lending grant does not allow the call.')
    const authorize = () => {
      const grant = this.authorize(ref.grantId, record.grant.holder, 'submit', issuer)
      if (bundleClaim !== undefined) {
        const key = bundleClaim.issuerKey()
        if (key === undefined || !verifiesLendingGrant(grant, key)) {
          throw new DeskRefusal('The lending grant signature is no longer valid.')
        }
      }
      return grant
    }
    const { grant } = record
    if (this.sandbox?.running(grant.id)) throw new DeskRefusal('The previous sandbox is still in use.')
    const tasks = this.tasks(grant.id)
    const task = this.task(tasks, ref)
    const taskWork = task.work
    if (stateOf(task) !== 'queued' || taskWork === undefined || (bundleClaim !== undefined && !('bundle' in taskWork))) {
      throw new DeskRefusal('This task is not ready to run.')
    }
    const started = Date.now()
    const elapsed = performance.now()
    const deadline = Math.min(grant.limits.until,
      started + Math.min(grant.limits.minuteBudget - record.usage.minutes, grant.limits.maxTaskMinutes) * 60_000)
    let tokens = 0
    let openGenerations = 0
    let allGenerationsReported = true
    const budget: TokenBudget = {
      remaining: () => grant.limits.tokenBudget - record.usage.tokens - tokens,
      spend: amount => {
        if (!whole(amount, 0) || amount > budget.remaining()) throw new Error('The lending task has no token budget left.')
        tokens += amount
      },
      beginGeneration: () => {
        openGenerations++
        return (amount, reported) => {
          budget.spend(amount)
          allGenerationsReported &&= reported
          openGenerations--
        }
      },
    }
    ref = { grantId: ref.grantId, taskId: ref.taskId, counter: ref.counter }
    let patch: LendingPatch | undefined
    let temporary: string | undefined
    let guestSignal: AbortSignal | undefined
    let sandboxClean = true
    let terminal: LendingTaskEvent['state'] = 'failed'
    let unsupportedRoute = false
    const state = (next: LendingTaskEvent['state'], receiptRun?: Task['receiptRun']) => {
      const latest = this.tasks(grant.id)
      const current = latest.find(each => each.taskId === ref.taskId && each.counter === ref.counter)
      if (current === undefined || !active(current)) return
      current.events.push({ state: next, at: Date.now() })
      if (unsupportedRoute) current.unsupportedRoute = true
      if (patch !== undefined) {
        const { unfinished } = patch
        current.result = patch.state === 'ready' ? { patch: patch.patch.toString('base64'), unfinished }
          : { patch: patch.localPatch.toString('base64'), unfinished, reason: patch.reason }
      }
      current.receiptRun = receiptRun
      if (!active(current) && patch?.state !== 'held') delete current.work
      this.save(latest, current)
      if (patch?.state === 'held') this.onHeld?.(ref, issuer, patch.reason)
      return current
    }
    state('running')
    this.audit({ kind: 'started', task: ref })
    try {
      authorize()
      lendingSandboxLimits(grant.sandbox)
      const { sandbox, seats } = this
      if (sandbox === undefined || seats === undefined) throw new Error('The lending sandbox is unavailable.')
      const context = seats.context(grant.id, bundleClaim !== undefined)
      const prepared = options?.prepare?.(context)
      if (prepared !== undefined) await prepared
      const recheck = () => {
        if (!active(this.task(this.tasks(grant.id), ref))) throw new DeskRefusal('The lending task was cancelled.')
        const current = authorize()
        if (!isDeepStrictEqual(grant, current)) throw new DeskRefusal('The lending grant changed.')
        if (Date.now() >= deadline) throw new DeskRefusal('The lending task has no time left.')
        const latest = seats.context(grant.id, bundleClaim !== undefined)
        if (latest.runtime !== context.runtime || latest.model !== context.model || latest.routeClass !== context.routeClass) {
          throw new LendingRouteUnavailable()
        }
        return latest
      }
      let result: T
      if ('bundle' in taskWork) {
        const { bundle, ...details } = taskWork
        recheck()
        temporary = await makeTemp('perkos-lending-checkout-')
        const source = join(temporary, 'checkout')
        const base = await unpackLendingBundle(Buffer.from(bundle, 'base64'), details, grant.limits.maxBundleBytes, source)
        recheck()
        sandboxClean = false
        result = await sandbox.run(grant, source, deadline, guest => {
          guestSignal = guest.signal
          return work(guest, recheck(), details, budget)
        }, {
          base, collect: output => { patch = output },
        })
        sandboxClean = true
        if (patch === undefined) throw new Error('The lending sandbox did not produce a patch.')
      } else {
        if (checkout === undefined) throw new DeskRefusal('This lending task needs a bundle.')
        result = await sandbox.run(grant, checkout, deadline, guest => work(guest, context, taskWork, budget))
      }
      sandboxClean = true
      terminal = 'done'
      return result
    } catch (error) {
      // The sandbox rethrows its deadline after cleanup. A teardown error replaces that reason.
      sandboxClean ||= patch?.unfinished === true && guestSignal?.aborted === true && guestSignal.reason === error
      terminal = patch?.unfinished ? 'cancelled' : 'failed'
      unsupportedRoute = error instanceof LendingRouteUnavailable
      throw error
    } finally {
      const cleaned = temporary === undefined || await removeRunTemp(temporary)
      const minutes = (performance.now() - elapsed) / 60_000
      this.grants.recordUsage(grant.id, { tasks: 0, tokens, minutes })
      this.audit({ kind: 'finished', task: ref, tokens, minutes })
      const ended = this.grants.list().find(each => each.grant.id === grant.id)?.endedAt !== undefined
      if (ended && cleaned && guestSignal?.aborted === true && openGenerations === 0 && allGenerationsReported && 'bundleHash' in taskWork) {
        this.grants.recordRevokedUsage(ref, taskWork.bundleHash, tokens, minutes)
      }
      if (!cleaned || ended || (!sandboxClean && (!patch?.unfinished || guestSignal?.aborted !== false))) patch = undefined
      const receiptRun = this.journal !== undefined && cleaned && sandboxClean && 'bundleHash' in taskWork
        ? { startedAt: started, endedAt: Math.max(started, Date.now()), bundleHash: taskWork.bundleHash, tokens, minutes } : undefined
      const current = state(ended ? 'cancelled' : !cleaned ? 'failed' : terminal, receiptRun)
      if (current !== undefined) {
        try { this.receipt(grant, ref, current) }
        catch (error) { this.journal?.report(grant.id, error) }
      }
    }
  }

  requestFor(deviceId: string): SavedRequest | undefined {
    return readJson(join(this.dir, 'request-' + deviceId + '.json'), undefined) as SavedRequest | undefined
  }

  request(deviceId: string, offer: LendingOffer, args: Record<string, unknown>, network: LinkRequest['network']): { received: true } {
    const { purpose, projectName, expectedTasks, limits, keepMemory } = args
    let wanted: LendingLimits
    try { wanted = lendingLimits(limits) } catch (error) {
      throw new DeskRefusal((error as Error).message)
    }
    if (!whole(expectedTasks, 1) || expectedTasks > wanted.taskLimit || !fitsLimits(wanted, offer.limits) || wanted.until <= Date.now()) {
      throw new DeskRefusal('The request must fit the offered limits.')
    }
    if (keepMemory !== undefined && typeof keepMemory !== 'boolean') throw new DeskRefusal('Choose whether to keep grant memory.')
    const request = { purpose: text(purpose, 'purpose', 2000, true), projectName: text(projectName, 'project name', 200),
      expectedTasks, limits: wanted, ...(keepMemory === true ? { keepMemory } : {}) }
    const previous = this.requestFor(deviceId)
    if (previous === undefined) {
      writeJson(join(this.dir, 'request-' + deviceId + '.json'), { ...request, at: Date.now(), network })
      this.changed()
    } else {
      const { at: _at, network: _network, ...body } = previous
      if (!isDeepStrictEqual(body, request)) throw new DeskRefusal('This invitation already has a lending request.')
    }
    return { received: true }
  }

  private file(grantId: string): string { return join(this.dir, 'tasks-' + grantId + '.json') }

  private tasks(grantId: string): Task[] { return readJson(this.file(grantId), []) as Task[] }

  private task(tasks: Task[], { taskId, counter }: LendingTaskRef): Task {
    const task = tasks.find(each => each.taskId === taskId)
    if (task === undefined || task.counter !== counter) throw new DeskRefusal('The task or its claim is no longer current.')
    return task
  }

  private save(tasks: Task[], task: Task): void {
    writeJson(this.file(task.grantId), [...tasks.filter(each => each.taskId !== task.taskId), task])
  }

  private status(task: Task): LendingTaskStatus {
    const { grantId, taskId, counter } = task
    const questions = task.events.flatMap(event => event.question ?? [])
    return { grantId, taskId, counter, state: stateOf(task), ...(active(task) ? { renewedAt: Date.now() } : {}),
      ...(questions.length ? { questions } : {}) }
  }

  private cancelTask(tasks: Task[], task: Task): LendingTaskStatus {
    if (active(task)) {
      if (task.events.some(event => event.state === 'running')) this.sandbox?.cancel(task.grantId)
      task.events.push({ state: 'cancelled', at: Date.now() })
      delete task.work
      delete task.question
      this.save(tasks, task)
    }
    return this.status(task)
  }

  private cancelClaim(tasks: Task[], ref: LendingTaskRef): LendingTaskStatus {
    const current = tasks.find(task => task.taskId === ref.taskId)
    if (current === undefined) {
      // At the permanent history limit, submit will always refuse a new task ID.
      if (tasks.length < taskHistoryLimit) this.save(tasks, { ...ref, events: [{ state: 'cancelled', at: Date.now() }] })
    } else if (current.counter === ref.counter) {
      return this.cancelTask(tasks, current)
    } else if (ref.counter > (current.cancelledThrough ?? current.counter)) {
      // A cancellation can reach the desk before its submission. Preserve the current claim.
      this.save(tasks, { ...current, cancelledThrough: ref.counter })
    }
    return { ...ref, state: 'cancelled' }
  }

  /** The lender can cancel a task it currently holds. */
  cancel(ref: LendingTaskRef, issuer: string): LendingTaskStatus {
    const record = this.grants.list().find(each => each.direction === 'lent' && each.grant.id === ref.grantId
      && each.grant.issuer === issuer)
    if (record === undefined || record.endedAt !== undefined || record.grant.limits.until <= Date.now()) {
      throw new DeskRefusal('This lending grant does not allow the call.')
    }
    const tasks = this.tasks(ref.grantId)
    return this.cancelTask(tasks, this.task(tasks, ref))
  }

  /** The seat posts questions locally. The borrower can read and answer only the current question. */
  ask(ref: LendingTaskRef, question: string, issuer: string): LendingQuestion {
    const record = this.grants.list().find(each => each.direction === 'lent' && each.grant.id === ref.grantId)
    if (record === undefined) throw new DeskRefusal('This lending grant does not allow the call.')
    this.authorize(ref.grantId, record.grant.holder, 'ask', issuer)
    const tasks = this.tasks(ref.grantId)
    const task = this.task(tasks, ref)
    if (!active(task) || stateOf(task) === 'waiting for an answer') throw new DeskRefusal('This task cannot take a new question.')
    const pending = { id: randomUUID(), text: text(question, 'question', 4000, true) }
    task.question = pending
    task.events.push({ state: 'waiting for an answer', at: Date.now(), question: { id: pending.id, kind: 'asked' } })
    this.save(tasks, task)
    this.audit({ kind: 'asked', task: { grantId: ref.grantId, taskId: ref.taskId, counter: ref.counter }, questionId: pending.id })
    return pending
  }

  private authorize(grantId: string, holder: string, action: LendingAction | 'end', issuer: string, returningPatch = false) {
    try { return this.grants.authorize(grantId, holder, action, Date.now(), issuer, returningPatch) }
    catch (error) { throw new DeskRefusal((error as Error).message) }
  }

  bundleLimit(grantId: string, holder: string, issuer: string): number {
    return this.authorize(grantId, holder, 'submit', issuer).limits.maxBundleBytes
  }

  heldPatches(): HeldNotice[] {
    return this.grants.list().flatMap(({ direction, grant, endedAt }) =>
      direction !== 'lent' || endedAt !== undefined ? [] : this.tasks(grant.id).flatMap<HeldNotice>(task =>
        task.result?.reason === undefined ? [] : [[this.status(task), grant.issuer, task.result.reason]]))
  }

  /** Local owner review regenerates the edited patch so every returned byte passes the scanner. */
  async reviewPatch(ref: LendingTaskRef, issuer: string, replacement?: Buffer): Promise<Buffer> {
    const grant = this.grants.list().find(record => record.direction === 'lent' && record.grant.id === ref.grantId
      && record.grant.issuer === issuer && record.endedAt === undefined)?.grant
    const before = this.tasks(ref.grantId)
    const task = this.task(before, ref)
    if (grant === undefined || task.result?.reason === undefined || task.work === undefined || !('bundle' in task.work)) {
      throw new DeskRefusal('This patch is no longer held for review.')
    }
    const { result, work } = task
    if (replacement === undefined) return Buffer.from(result.patch, 'base64')
    if (replacement.length > grant.limits.maxPatchBytes) throw new DeskRefusal('The patch exceeds the grant’s patch limit.')
    if (task.reviewPending) throw new DeskRefusal('The previous lending review checkout has not been confirmed deleted.')
    task.reviewPending = true
    this.save(before, task)
    let dir: string | undefined
    let patch: Extract<LendingPatch, { state: 'ready' }>
    try {
      dir = await makeTemp('perkos-lending-review-')
      const checkout = join(dir, 'checkout')
      const base = await unpackLendingBundle(Buffer.from(work.bundle, 'base64'), work, grant.limits.maxBundleBytes, checkout)
      const normalized = await normalizeLendingPatch(checkout, base, replacement, grant.limits.maxPatchBytes, { unfinished: result.unfinished })
      if (normalized.state === 'held') throw new DeskRefusal(normalized.reason)
      patch = normalized
    } finally {
      if (dir !== undefined && !await removeRunTemp(dir)) throw new DeskRefusal('The lending review checkout could not be deleted.')
      const latest = this.tasks(ref.grantId)
      const current = this.task(latest, ref)
      delete current.reviewPending
      this.save(latest, current)
    }
    this.authorize(grant.id, grant.holder, 'result', issuer, true)
    const tasks = this.tasks(grant.id)
    const current = this.task(tasks, ref)
    if (current.result?.reason === undefined) throw new DeskRefusal('This patch is no longer held for review.')
    current.result = { patch: patch.patch.toString('base64'), unfinished: patch.unfinished }
    delete current.work
    this.save(tasks, current)
    this.receipt(grant, { grantId: ref.grantId, taskId: ref.taskId, counter: ref.counter }, current)
    return patch.patch
  }

  call(method: 'lend.submit', args: Record<string, unknown>, holder: string, issuer: string): LendingTaskStatus
  call(method: TaskMethod, args: Record<string, unknown>, holder: string, issuer: string): unknown
  call(method: TaskMethod, args: Record<string, unknown>, holder: string, issuer: string): unknown {
    const { grantId, taskId, counter } = args
    if (typeof grantId !== 'string' || !/^[a-f\d-]{36}$/.test(grantId)) throw new DeskRefusal('A lending grant is required.')
    if (method === 'lend.outcome') {
      const grant = this.authorize(grantId, holder, 'result', issuer, true)
      const { receipt } = args
      if (!verifiesLendingReceipt(receipt, grant) || !('outcome' in receipt)
        || receipt.taskId !== taskId || receipt.counter !== counter) {
        throw new DeskRefusal('A signed outcome for this lending grant is required.')
      }
      const key = this.journal?.key()
      if (key === undefined) throw new Error('The lending journal signing key is unavailable.')
      this.grants.recordReceipt(key, receipt)
      return { receiptHash: lendingReceiptHash(receipt) }
    }
    const action = method === 'lend.answer' ? 'ask' : method.slice(5) as LendingAction | 'end'
    const grant = this.authorize(grantId, holder, action, issuer, action === 'result')
    const refValid = identifier(taskId) && whole(counter, 0)
    const tasks = method === 'lend.end' ? [] : this.tasks(grantId)
    const result = action === 'result' && refValid
      ? tasks.find(task => task.taskId === taskId && task.counter === counter)?.result : undefined
    if (action === 'result' && (result === undefined || result.reason !== undefined)) this.authorize(grantId, holder, action, issuer)
    if (method === 'lend.end') {
      if (args.keepMemory !== undefined) {
        if (typeof args.keepMemory !== 'boolean') throw new DeskRefusal('Choose whether to keep grant memory.')
        this.seats?.keepMemory(grantId, args.keepMemory)
      }
      this.grants.end(grantId)
      return { ended: true }
    }
    if (!refValid) throw new DeskRefusal('A task ID and claim counter are required.')
    const ref = { grantId, taskId, counter }
    if (method === 'lend.submit') return this.submit(tasks, ref, submission(args, grant.limits.maxBundleBytes))
    if (method === 'lend.cancel') return this.cancelClaim(tasks, ref)
    const task = this.task(tasks, ref)
    const methods: Record<Exclude<TaskMethod, 'lend.submit' | 'lend.cancel' | 'lend.end' | 'lend.outcome'>, () => unknown> = {
      'lend.status': () => this.status(task),
      'lend.events': () => task.events,
      'lend.ask': () => stateOf(task) === 'waiting for an answer' ? task.question : null,
      'lend.answer': () => {
        const answer = text(args.text, 'answer', 4000, true)
        if (task.question === undefined || task.question.id !== args.questionId) throw new DeskRefusal('The question is no longer current.')
        if (stateOf(task) === 'waiting for an answer') {
          task.question.answer = answer
          task.events.push({ state: task.events[task.events.length - 2]!.state, at: Date.now(),
            question: { id: task.question.id, kind: 'answered' } })
          this.save(tasks, task)
          this.audit({ kind: 'answered', task: ref, questionId: task.question.id })
        } else if (task.question.answer !== answer) throw new DeskRefusal('The question is no longer current.')
        return this.status(task)
      },
      'lend.result': () => {
        if (task.unsupportedRoute === true) throw new DeskRefusal(LendingRouteUnavailable.reason)
        if (result === undefined) return null
        if (result.reason !== undefined) throw new DeskRefusal('The lender is reviewing the patch.')
        const receipt = this.receipt(grant, ref, task)
        this.audit({ kind: 'delivered', task: ref })
        return receipt === undefined ? result : { ...result, receipt }
      },
    }
    return methods[method]()
  }

  private submit(tasks: Task[], ref: LendingTaskRef, work: Work): LendingTaskStatus {
    const digest = createHash('sha256').update(JSON.stringify(work)).digest('base64url')
    const old = tasks.find(task => task.taskId === ref.taskId)
    if (old !== undefined && ref.counter <= old.counter) {
      if (ref.counter === old.counter && (old.digest === undefined || digest === old.digest)) return this.status(old)
      throw new DeskRefusal('The task or its claim is no longer current.')
    }
    if (old?.cancelledThrough !== undefined && ref.counter <= old.cancelledThrough) return { ...ref, state: 'cancelled' }
    if (old !== undefined && active(old) && old.events.some(event => event.state === 'running')) {
      throw new DeskRefusal('Cancel the active task before replacing its claim.')
    }
    if (old?.result?.reason !== undefined) throw new DeskRefusal('The lender is reviewing the patch.')
    if (tasks.some(task => task.taskId !== ref.taskId && active(task))) throw new DeskRefusal('This grant already has a queued or active task.')
    // Keep cancelled task IDs so a replay cannot reopen them. Bound the retained history per grant.
    if (old === undefined && tasks.length >= taskHistoryLimit) throw new DeskRefusal('This grant has reached its task history limit.')
    const task: Task = { ...ref, digest, work, events: [{ state: 'queued', at: Date.now() }] }
    this.save(tasks, task)
    this.audit({ kind: 'submitted', task: ref, textHash: lendingContentHash(work.text),
      bundleHash: 'bundleHash' in work ? work.bundleHash : lendingContentHash(JSON.stringify(work.files)) })
    return this.status(task)
  }
}
