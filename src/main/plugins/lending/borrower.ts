import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { LendingGrant, LendingGrantView, LendingOutcome, LendingPatchPayload, SettledLendingReceipt, Task } from '../../../shared/contract'
import { looksSecret } from '../../../shared/knowledge-scan'
import { TASK_LEASE_RENEW_MS } from '../../../shared/routing'
import { LendingGrants } from '../../core/lending-grant'
import { readJson, writeJson } from '../../core/store'
import { BorrowerAttempts, type BorrowerAttemptRecord, type BorrowerClaimAuthority } from './borrower-attempt'
import { createLendingBundle, lendingCommitId, lendingGit, withLendingObjects } from './bundle'
import { countersignLendingReceipt, lendingContentHash, lendingReceiptHash, lendingReceipts, sameLendingClaim, verifiedPatchReceipt, verifiesLendingReceipt } from './journal'
import { normalizeLendingPatch } from './patch'

const SEAT = 'lending:'
export const borrowedSeatId = (grantId: string): string => SEAT + grantId
export const isBorrowedSeat = (id: string | undefined): boolean => id?.startsWith(SEAT) === true
export const borrowedSeatGrant = (id: string | undefined): string | undefined =>
  id?.startsWith(SEAT) ? id.slice(SEAT.length) : undefined

declare module '@deepseek-ai/cordis' {
  interface Context {
    lendingBorrower: LendingBorrower
  }
}

type ReturnedDelivery = { branch: string; path: string; base: string; tree: string; repository: string; common: string; projectId: string; brief: string }
type SavedAttempt = { record: BorrowerAttemptRecord; result?: LendingPatchPayload; bundleHash?: string; brief?: string; returned?: ReturnedDelivery }
type Claim = NonNullable<ReturnType<BorrowerClaimAuthority['currentClaim']>>
type ReturnedRetry = ReturnedDelivery & { source: Claim; counter: number; grantId: string; receiptHash: string; bundleHash: string; runId: string; runNumber: number; briefAtSelection: string }

function lendingText(task: Task): string {
  const scope = task.files?.length ? 'Allowed files: ' + JSON.stringify(task.files) : undefined
  return [task.name, task.prompt, scope].filter(Boolean).join('\n\n')
}

function lendingAcceptance(task: Task): string {
  return task.acceptance?.trim() || 'Complete and verify the work described in the task.'
}

function briefHash(text: string, acceptance: string): string {
  return lendingContentHash(JSON.stringify([text, acceptance]))
}

function lendingBrief(task: Task): string {
  return briefHash(lendingText(task), lendingAcceptance(task))
}

export class LendingBorrower extends Service {
  static readonly inject = ['nodes', 'projects']

  private readonly attempts: BorrowerAttempts
  private readonly stop = new AbortController()
  private readonly calls = new Map<string, { grantId: string; stop: AbortController; signal: AbortSignal }>()
  private readonly cancelling = new Set<string>()
  private readonly directory: string
  private readonly grants: LendingGrants
  private readonly pendingOutcomes = new Map<string, { grant: LendingGrant; receipt: SettledLendingReceipt }>()
  private readonly sendingOutcomes = new Set<string>()

  constructor(ctx: Context, private readonly options: {
    dataDir: string
    pollMs?: number
  }) {
    super(ctx, 'lendingBorrower')
    this.directory = join(options.dataDir, 'borrowed-attempts')
    this.grants = new LendingGrants(join(options.dataDir, 'lending-grants.json'), () => {})
    this.attempts = new BorrowerAttempts(async (method, args, signal) => {
      const grant = this.grant(borrowedSeatId(args.grantId))?.grant
      if (grant === undefined) throw new Error('The lending grant is unavailable.')
      const signals = [this.stop.signal, AbortSignal.timeout(20_000)]
      if (signal !== undefined) signals.push(signal)
      const run = method === 'lend.cancel' ? undefined : this.calls.get(args.taskId)?.signal
      if (run !== undefined) signals.push(run)
      const joined = AbortSignal.any(signals)
      joined.throwIfAborted()
      const { grantId, taskId, counter } = args
      const ref = { grantId, taskId, counter }
      const key = this.ctx.nodes.key
      if (key !== undefined && 'text' in args && typeof args.text === 'string' && 'bundleHash' in args && typeof args.bundleHash === 'string') {
        this.grants.recordTaskEvent(key, { kind: 'submitted', task: ref, textHash: lendingContentHash(args.text), bundleHash: args.bundleHash }, true)
      }
      const response = await this.ctx.nodes.borrowTask(this.lender(grant), grant, method, args, joined)
      joined.throwIfAborted()
      if (key !== undefined && response && 'state' in response && response.grantId === grantId
        && response.taskId === taskId && response.counter === counter) {
        if (response.state === 'running' || response.state === 'waiting for an answer') {
          this.grants.recordTaskEvent(key, { kind: 'started', task: ref }, true)
        }
        for (const { id, kind } of response.questions ?? []) {
          this.grants.recordTaskEvent(key, { kind, task: ref, questionId: id }, true)
        }
      }
      if (method === 'lend.status' && response && 'state' in response && response.state === 'done'
        && response.grantId === args.grantId && response.taskId === args.taskId && response.counter === args.counter) {
        const saved = this.latest(args.taskId)?.record
        const task = saved?.phase === 'submitted' && this.match(args.taskId, saved.claim)
        if (task) this.ctx.projects.renewTaskLease(task)
      }
      return response
    }, {
      currentClaim: id => this.claim(this.ctx.projects.task(id)),
      renewLease: (id, claim) => {
        const task = this.match(id, claim)
        return task !== undefined && this.ctx.projects.renewTaskLease(task) !== undefined
      },
      applyResult: (ref, claim, result) => {
        const saved = this.latest(ref.taskId)
        if (saved?.record.ref.counter !== ref.counter || saved.record.ref.grantId !== ref.grantId
          || this.match(ref.taskId, claim) === undefined) return false
        const record = this.grant(borrowedSeatId(ref.grantId))
        if (record === undefined || record.endedAt !== undefined) return false
        const key = this.ctx.nodes.key
        if (result.receipt !== undefined) {
          const receipt = verifiedPatchReceipt(result.receipt, record.grant, ref, Buffer.from(result.patch, 'base64'))
          if (saved.bundleHash !== undefined && saved.bundleHash !== receipt.bundleHash) {
            throw new Error('The lending receipt does not match the submitted bundle.')
          }
          if (key === undefined) throw new Error('The lending journal signing key is unavailable.')
          this.grants.recordTaskEvent(key, { kind: 'started', task: ref }, true)
          this.grants.recordTaskEvent(key, { kind: 'finished', task: ref, tokens: receipt.tokens, minutes: receipt.minutes }, true)
          this.grants.recordReceipt(key, receipt)
        }
        if (key !== undefined) this.grants.recordTaskEvent(key, { kind: 'delivered', task: ref }, true)
        this.save({ ...saved, result })
        return true
      },
    }, {
      latest: id => this.latest(id)?.record,
      save: record => this.save({ record }),
    })
    for (const file of existsSync(this.directory) ? readdirSync(this.directory) : []) {
      if (!/^[a-f\d]{64}\.json$/.test(file)) continue
      const latest = (readJson(join(this.directory, file), []) as SavedAttempt[]).at(-1)?.record
      if (latest?.phase === 'cancel-pending') this.cancelling.add(latest.ref.taskId)
    }
    for (const { direction, grant, endedAt } of this.grants.list()) {
      if (direction !== 'borrowed' || endedAt !== undefined) continue
      try {
        for (const receipt of lendingReceipts(this.grants.journal(grant.id))) {
          if ('outcome' in receipt) this.pendingOutcomes.set(lendingReceiptHash(receipt), { grant, receipt })
        }
      } catch (error) { this.report(grant.id, error) }
    }
    const retry = () => {
      for (const id of this.cancelling) void this.cancel(id).catch(error => this.report(id, error))
      for (const hash of this.pendingOutcomes.keys()) void this.sendOutcome(hash)
    }
    ctx.on('nodes/changed', retry)
    ctx.on('lending/notice', (_seat, notice) => {
      if (notice !== 'ended') return
      for (const { grantId, stop } of this.calls.values()) {
        if (this.grant(borrowedSeatId(grantId))?.endedAt !== undefined) stop.abort(new Error('The lending grant ended.'))
      }
    })
    ctx.effect(() => {
      retry()
      const timer = setInterval(retry, TASK_LEASE_RENEW_MS).unref()
      return () => {
        clearInterval(timer)
        this.stop.abort()
      }
    })
  }

  private lender(grant: LendingGrant): string {
    // The fingerprint locates the link. borrowTask authenticates the grant and both full keys.
    const fingerprint = Buffer.from(grant.issuer, 'base64url').subarray(0, 8).toString('hex').toUpperCase().match(/.{4}/g)?.join('-')
    const peers = this.ctx.nodes.list().filter(node => node.fingerprint === fingerprint && fingerprint !== undefined)
    if (peers.length !== 1) throw new Error('The lending computer is unavailable.')
    return peers[0]!.id
  }

  assertGrantActive(seatId: string | undefined): void {
    const record = this.grant(seatId)
    if (record === undefined || record.endedAt !== undefined) throw new Error('The lending grant ended.')
  }

  recordOutcome(task: Task, outcome: LendingOutcome): void {
    const grantId = borrowedSeatGrant(task.agentId)
    const entry = this.latest(task.id)
    const saved = entry?.record
    if (grantId === undefined || saved?.ref.grantId !== grantId || saved.claim.runId !== task.attempt?.runId
      || saved.claim.ownerNode !== task.ownerNode || saved.claim.counter !== task.ownerCounter
      || task.ownerNode !== this.ctx.nodes.self().id) return
    const record = this.grant(task.agentId)
    if (record === undefined) return
    const receipt = lendingReceipts(this.grants.journal(grantId)).find(each => sameLendingClaim(each, saved.ref))
    if (receipt === undefined || 'outcome' in receipt) return
    const key = this.ctx.nodes.key
    if (key === undefined) throw new Error('The lending journal signing key is unavailable.')
    const settled = countersignLendingReceipt(key, record.grant, receipt, outcome)
    if (outcome === 'sent back' && entry !== undefined && saved.phase === 'finished' && saved.state === 'done' && !saved.recovered
      && task.branch === 'perkos/borrowed-' + saved.claim.runId && task.worktree && task.diffStart && task.diffBase === task.diffStart && task.reviewTree) {
      const checkout = this.ctx.projects.readyFolder(task.projectId)
      const brief = lendingBrief(task)
      const submission = this.grants.journal(grantId).entries.some(({ event }) => event.kind === 'submitted'
        && sameLendingClaim(event.task, saved.ref) && event.textHash === lendingContentHash(lendingText(task)))
      if (checkout?.common && submission && (entry.brief === undefined || entry.brief === brief)) {
        try {
          this.save({ ...entry, returned: { branch: task.branch, path: task.worktree, base: task.diffStart,
            tree: task.reviewTree, repository: checkout.path, common: checkout.common, projectId: task.projectId, brief } })
        } catch (error) { this.report(task.id, error) }
      }
    }
    this.grants.recordReceipt(key, settled)
    const hash = lendingReceiptHash(settled)
    this.pendingOutcomes.set(hash, { grant: record.grant, receipt: settled })
    void this.sendOutcome(hash)
  }

  private retryFile(id: string): string {
    return this.file(id).replace(/\.json$/, '-retry.json')
  }

  private retryReceipt(taskId: string, grant: LendingGrant, saved: SavedAttempt | undefined) {
    const record = saved?.record
    if (record?.phase !== 'finished' || record.state !== 'done' || record.recovered || record.ref.taskId !== taskId || record.ref.grantId !== grant.id) return
    const journal = this.grants.journal(grant.id)
    const receipt = lendingReceipts(journal).find(each => sameLendingClaim(each, record.ref))
    if (receipt === undefined || !('outcome' in receipt) || receipt.outcome !== 'sent back' || saved?.bundleHash !== receipt.bundleHash
      || !verifiesLendingReceipt(receipt, grant)) return
    return receipt
  }

  private returnedDelivery(task: Task, grant: LendingGrant, saved: SavedAttempt | undefined) {
    const delivery = saved?.returned
    const prior = saved?.record
    const receipt = this.retryReceipt(task.id, grant, saved)
    const { runId: previousRun, runNumber } = task.attempt ?? {}
    if (task.status !== 'Backlog' || task.agentId !== undefined || prior === undefined || delivery === undefined || receipt === undefined
      || prior.claim.ownerNode !== task.ownerNode || prior.claim.counter !== task.ownerCounter || prior.claim.runId !== previousRun
      || runNumber === undefined || !Number.isSafeInteger(runNumber + 1) || task.pr !== undefined || task.mergeRequest !== undefined
      || delivery.projectId !== task.projectId || delivery.branch !== task.branch || delivery.path !== task.worktree
      || delivery.base !== task.diffStart || delivery.base !== task.diffBase || delivery.brief !== lendingBrief(task)) {
      return
    }
    return { delivery, prior, receipt, runNumber }
  }

  returnedRetryGrant(task: Task): LendingGrant | undefined {
    const saved = this.latest(task.id)
    if (saved?.returned === undefined) return
    const record = this.availableGrant(borrowedSeatId(saved.record.ref.grantId))
    if (record && this.returnedDelivery(task, record.grant, saved)) return record.grant
  }

  prepareReturnedRetry(task: Task, grant: LendingGrant): void {
    const existing = this.selectedReturnedRetry(task)
    if (existing?.grantId === grant.id && task.status === 'Backlog') return
    const match = this.returnedDelivery(task, grant, this.latest(task.id))
    if (match === undefined) throw new Error('Choose the same borrowed seat for its unchanged, signed returned delivery.')
    const { delivery, prior, receipt, runNumber } = match
    const briefAtSelection = lendingContentHash(JSON.stringify([delivery.brief, task.feedback ?? '']))
    writeJson(this.retryFile(task.id), { ...delivery, source: prior.claim, counter: prior.ref.counter, grantId: grant.id,
      receiptHash: lendingReceiptHash(receipt), bundleHash: receipt.bundleHash, runId: randomUUID(), runNumber: runNumber + 1,
      briefAtSelection } satisfies ReturnedRetry)
  }

  selectedReturnedRetry(task: Task): ReturnedRetry | undefined {
    if (task.branch === undefined || task.worktree === undefined) return
    const retry = readJson(this.retryFile(task.id), undefined) as ReturnedRetry | undefined
    if (retry === undefined || task.ownerNode !== this.ctx.nodes.self().id || task.ownerNode !== retry.source.ownerNode
      || task.ownerCounter !== retry.source.counter || task.projectId !== retry.projectId || task.worktree !== retry.path
      || task.branch !== retry.branch || task.diffStart !== retry.base || task.diffBase !== retry.base || task.pr !== undefined
      || task.mergeRequest !== undefined || borrowedSeatGrant(task.agentId) !== retry.grantId
      || (task.attempt?.runId !== retry.source.runId && task.attempt?.runId !== retry.runId)
      || retry.briefAtSelection !== lendingContentHash(JSON.stringify([lendingBrief(task), task.feedback ?? '']))) return
    const grant = this.grant(task.agentId)?.grant
    if (grant === undefined) return
    const prior = this.history(task.id)[retry.counter]
    const receipt = this.retryReceipt(task.id, grant, prior)
    if (receipt !== undefined && lendingReceiptHash(receipt) === retry.receiptHash && receipt.bundleHash === retry.bundleHash) return retry
  }

  private async sendOutcome(hash: string): Promise<void> {
    const pending = this.pendingOutcomes.get(hash)
    if (pending === undefined || this.stop.signal.aborted || this.sendingOutcomes.has(hash)) return
    const { grant, receipt } = pending
    if (this.grant(borrowedSeatId(grant.id))?.endedAt !== undefined) {
      this.pendingOutcomes.delete(hash)
      return
    }
    this.sendingOutcomes.add(hash)
    try {
      const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(20_000)])
      const { grantId, taskId, counter } = receipt
      const reply = await this.ctx.nodes.borrowTask(this.lender(grant), grant, 'lend.outcome', { grantId, taskId, counter, receipt }, signal)
      if (reply?.receiptHash !== hash) throw new Error('The lender acknowledged a different receipt.')
      this.pendingOutcomes.delete(hash)
    } catch (error) { this.report(receipt.taskId, error) }
    finally { this.sendingOutcomes.delete(hash) }
  }

  grant(seatId: string | undefined): LendingGrantView | undefined {
    if (!isBorrowedSeat(seatId)) return
    return this.grants.list().find(record => record.direction === 'borrowed' && borrowedSeatId(record.grant.id) === seatId)
  }

  private availableGrant(seatId: string): LendingGrantView | undefined {
    const record = this.grant(seatId)
    if (record === undefined || record.endedAt !== undefined || record.grant.limits.until <= Date.now()
      || !(['submit', 'status', 'result', 'cancel'] as const).every(action => record.grant.may.includes(action))
      || record.grant.terms.outputOwner !== 'borrower' || record.grant.sandbox === undefined
      || record.usage.tasks >= record.grant.limits.taskLimit
      || record.usage.tokens >= record.grant.limits.tokenBudget || record.usage.minutes >= record.grant.limits.minuteBudget) {
      return
    }
    return record
  }

  available(seatId: string): LendingGrantView {
    const record = this.availableGrant(seatId)
    if (record === undefined) throw new Error('This lending grant is unavailable for new tasks.')
    return record
  }

  claim(task: Task | undefined): Claim | undefined {
    if (task?.status !== 'In progress' || task.ownerNode !== this.ctx.nodes.self().id || !isBorrowedSeat(task.agentId)
      || task.ownerCounter === undefined || task.attempt?.agentId !== task.agentId || task.attempt === undefined) return
    return { ownerNode: task.ownerNode, counter: task.ownerCounter, runId: task.attempt.runId }
  }

  match(id: string, expected: Claim): Task | undefined {
    const task = this.ctx.projects.task(id)
    const claim = this.claim(task)
    if (claim?.ownerNode === expected.ownerNode && claim.counter === expected.counter && claim.runId === expected.runId) return task
  }

  private file(id: string): string {
    return join(this.directory, createHash('sha256').update(id).digest('hex') + '.json')
  }

  private history(id: string): SavedAttempt[] {
    return readJson(this.file(id), []) as SavedAttempt[]
  }

  private latest(id: string): SavedAttempt | undefined {
    return this.history(id).at(-1)
  }

  private save(saved: SavedAttempt): void {
    const { record, result } = saved
    const { taskId, counter } = record.ref
    const history = this.history(taskId)
    const previous = history[counter]
    history[counter] = {
      record: record.phase === 'submitting' ? record : { ...record, body: { text: '', acceptance: '', files: [] } },
      result: result ?? previous?.result,
      bundleHash: 'bundleHash' in record.body ? record.body.bundleHash : previous?.bundleHash,
      brief: record.body.text === '' ? previous?.brief : briefHash(record.body.text, record.body.acceptance),
      returned: saved.returned ?? previous?.returned,
    }
    writeJson(this.file(taskId), history)
  }

  forgetPatch(id: string, runId: string): void {
    const history = this.history(id)
    const saved = history.at(-1)
    if (saved?.record.claim.runId !== runId || saved.result === undefined) return
    const { result: _patch, ...kept } = saved
    history[history.length - 1] = kept
    writeJson(this.file(id), history)
  }

  async cancel(id: string): Promise<void> {
    const record = this.latest(id)?.record
    if (record === undefined || record.phase === 'finished') {
      if (record !== undefined) this.forgetPatch(id, record.claim.runId)
      this.cancelling.delete(id)
      return
    }
    const grant = this.grant(borrowedSeatId(record.ref.grantId))
    if (grant?.endedAt !== undefined) {
      this.save({ record: { ...record, phase: 'finished', state: 'cancelled', recovered: true } })
      this.cancelling.delete(id)
      return
    }
    this.cancelling.add(id)
    await this.attempts.recover(id)
    this.cancelling.delete(id)
  }

  async patch(task: Task, repository: string, base: string, signal: AbortSignal, retry?: ReturnedRetry): Promise<Buffer | undefined> {
    const claim = this.claim(task)
    if (claim === undefined) return
    const previous = this.latest(task.id)?.record
    const resume = previous?.claim.runId === claim.runId
    const record = resume ? this.grant(task.agentId) : this.available(task.agentId!)
    if (record === undefined || record.endedAt !== undefined) throw new Error('The lending grant is unavailable.')
    const { grant } = record
    const stop = new AbortController()
    signal = AbortSignal.any([signal, stop.signal])
    this.calls.set(task.id, { grantId: grant.id, stop, signal })
    try {
      let state
      if (!resume) {
        if (previous !== undefined && previous.phase !== 'finished') await this.cancel(task.id)
        const text = lendingText(task)
        const acceptance = lendingAcceptance(task)
        if (text.length > 32_000 || acceptance.length > 16_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text + acceptance)) {
          throw new Error('The task brief exceeds the lending desk’s text limits.')
        }
        const notes = task.feedback?.slice(0, 4000)
        if (looksSecret([text, acceptance, notes].join('\n'))) throw new Error('The lending task brief contains a secret.')
        const bundle = await createLendingBundle(repository, base, grant.limits.maxBundleBytes)
        signal.throwIfAborted()
        const latest = this.match(task.id, claim)
        if (latest === undefined) return
        if (retry !== undefined) {
          this.available(latest.agentId!)
          if (this.selectedReturnedRetry(latest)?.runId !== retry.runId || bundle.bundleHash !== retry.bundleHash) {
            throw new Error('The returned lending delivery or its base changed.')
          }
        }
        state = await this.attempts.start(grant.id, task.id, { text, acceptance, ...(notes ? { notes } : {}),
          bundleHash: bundle.bundleHash, bundleBytes: bundle.bundleBytes, bundle: bundle.bytes.toString('base64') }).catch(error => {
          this.report(task.id, error)
          return undefined
        })
      }
      while (!signal.aborted && !this.stop.signal.aborted) {
        const current = this.match(task.id, claim)
        if (current === undefined) return
        if (this.grant(task.agentId)?.endedAt !== undefined) throw new Error('The lending grant ended.')
        const saved = this.latest(task.id)
        if (saved?.record.claim.runId === claim.runId && saved.result !== undefined) {
          const payload = saved.result
          if (payload.unfinished) throw new Error('The lender returned an unfinished patch.')
          const bytes = Buffer.from(payload.patch, 'base64')
          if (payload.receipt !== undefined) verifiedPatchReceipt(payload.receipt, grant, saved.record.ref, bytes)
          if (bytes.length === 0) return bytes
          const normalized = await normalizeLendingPatch(repository, base, bytes, grant.limits.maxPatchBytes)
          signal.throwIfAborted()
          this.assertGrantActive(task.agentId)
          if (normalized.state === 'held') throw new Error(normalized.reason)
          return normalized.patch
        }
        if (saved?.record.phase === 'finished' && saved.record.claim.runId === claim.runId) state = saved.record.state
        if (state === 'failed' || state === 'rejected' || state === 'cancelled') throw new Error(`The lending task was ${state}.`)
        await delay(this.options.pollMs ?? TASK_LEASE_RENEW_MS, undefined, { signal: AbortSignal.any([signal, this.stop.signal]), ref: false })
        const latest = this.match(task.id, claim)
        if (latest === undefined || this.ctx.get('router')?.reclaimBorrowed(latest)) return
        state = await this.attempts.poll(task.id).catch(error => {
          this.report(task.id, error)
          return undefined
        })
      }
      stop.signal.throwIfAborted()
    } finally {
      this.calls.delete(task.id)
    }
  }

  private report(id: string, error: unknown): void {
    if (!this.stop.signal.aborted && this.calls.get(id)?.signal.aborted !== true) {
      this.ctx.get('log')?.error('work.step', 'lending task poll', error, { taskId: id, expected: true })
    }
  }
}

export class BorrowedCheckoutChanged extends Error {}

export async function applyBorrowedPatch(folder: string, base: string, patch: Buffer, files: string[] | undefined,
  current: () => void): Promise<void> {
  lendingCommitId(base)
  await withLendingObjects(folder, async dir => {
    const path = join(dir, 'borrowed.patch')
    if (patch.length > 0) {
      await lendingGit(dir, ['read-tree', base + '^{commit}'])
      await writeFile(path, patch, { mode: 0o600 })
      await lendingGit(dir, ['apply', '--cached', '--binary', path])
      if (files?.length) {
        const changed = (await lendingGit(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z', base, '--']))
          .toString().split('\0').filter(Boolean)
        if (changed.some(file => !files.includes(file))) throw new Error('The lending patch changes files outside the task’s scope.')
      }
    }
    if ((await lendingGit(folder, ['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim() !== base) {
      throw new BorrowedCheckoutChanged('The lending checkout no longer has its submitted base.')
    }
    const status = await lendingGit(folder, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])
    if (status.length !== 0) throw new BorrowedCheckoutChanged('The lending checkout has uncommitted changes.')
    current()
    if (patch.length > 0) await lendingGit(folder, ['apply', '--index', '--binary', path])
  })
}
