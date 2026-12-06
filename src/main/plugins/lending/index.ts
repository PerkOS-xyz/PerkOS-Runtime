import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow, Dialog } from 'electron'
import { LENDING_TASK_STATES, type LendingDeskCalls, type LendingGrant, type LendingOffer, type LendingTaskRef } from '../../../shared/contract'
import { objectOf } from '../../core/link-exchange'
import { verifiesLendingGrant } from '../../core/lending-grant'
import { linkNetwork } from '../../core/link-requests'
import { pinnedPost, PinnedLinkAgent } from '../../core/link-tls'
import { signedBy, thumbprintOf, type NodeKey, type PublicJwk } from '../../core/node-key'
import { DeskRefusal, type LendingDesk, type TaskMethod } from './desk'
import { createLendingBundle, encodedArtifactBytes } from './bundle'
import { verifiedPatchReceipt } from './journal'
import { builtinLendingExecutor, LendingRunner, type LendingExecutorResolver } from './runner'
import { LendingBorrower } from './borrower'
import type { LendingSandbox } from './sandbox'

export const name = 'lending'
export const LENDING_PATH = '/lend'
export const LENDING_NOT_SUPPORTED = 'Lending is not supported by this computer.'
const PROOF = 'perkos-lending-call-v1+jwt'
const PROOF_HEADER = 'perkos-lending-proof'
const BUNDLE_GRANT_HEADER = 'perkos-lending-bundle-grant'
const MAX_CALL_BYTES = 128 * 1024

const taskMethods: ReadonlySet<string> = new Set<TaskMethod>([
  'lend.submit', 'lend.status', 'lend.events', 'lend.ask', 'lend.answer', 'lend.cancel', 'lend.result', 'lend.outcome', 'lend.end',
])
const statusMethods: ReadonlySet<keyof LendingDeskCalls> = new Set(['lend.submit', 'lend.status', 'lend.answer', 'lend.cancel'])

const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('base64url')

type DeskPeer = { id: string; key: PublicJwk; offer(): LendingOffer | undefined }
type DeskAccess = { issuer: string; offer(invitation: unknown): LendingOffer | undefined; borrower(): DeskPeer | undefined }
type DeskLink = { address: string; lender: PublicJwk; borrower?: { token: string; key: NodeKey } }
export type DeskListener = (request: IncomingMessage, response: ServerResponse, access: () => DeskAccess | undefined) => Promise<void>

function requireSubmissionGrant(link: DeskLink, grant: LendingGrant | undefined, grantId: unknown): void {
  if (grant === undefined || !verifiesLendingGrant(grant, link.lender) || grant.id !== grantId
    || grant.holder !== link.borrower?.key.thumbprint || !grant.may.includes('submit') || grant.limits.until <= Date.now()) {
    throw new Error('A current lending grant for this borrower and lender is required to submit work.')
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'lending/patch-held'(...patch: Parameters<NonNullable<LendingDesk['onHeld']>>): void
  }
}

export function apply(ctx: Context, { desk, sandbox, register, resolveExecutor = builtinLendingExecutor(ctx) }: {
  desk: LendingDesk; sandbox: LendingSandbox; register: (listen: DeskListener) => () => void
  resolveExecutor?: LendingExecutorResolver<unknown>
}): void {
  const runner = new LendingRunner(desk, resolveExecutor)
  desk.configureJournal(() => ctx.get('nodes')?.key, (grantId, error) => {
    ctx.get('log')?.error('io.step', 'lending audit', error, { extra: { grantId } })
  })
  const dispatches = new Map<string, { tail: Promise<void>; claims: Set<string> }>()
  let recovery = Promise.resolve()
  let disposed = false
  const dispatch = (ref: LendingTaskRef, holder: string, issuer: string): void => {
    const { grantId, taskId, counter } = ref
    const queue = dispatches.get(grantId) ?? { tail: Promise.resolve(), claims: new Set<string>() }
    const claim = `${taskId}:${counter}`
    if (queue.claims.has(claim)) return
    queue.claims.add(claim)
    queue.tail = queue.tail.then(async () => {
      await recovery
      if (disposed) return
      await runner.run({ grantId, taskId, counter }, issuer, undefined, { holder, issuerKey: () => ctx.get('nodes')?.key?.jwk })
    }).catch(error => {
      // Guest command errors can include task or file contents.
      const reason = error instanceof DeskRefusal ? error : 'The isolated lending run failed.'
      ctx.get('log')?.error('io.step', 'lending execution', reason, { expected: true, extra: { grantId, taskId, counter } })
    }).finally(() => {
      queue.claims.delete(claim)
      if (queue.claims.size === 0) dispatches.delete(grantId)
    })
    dispatches.set(grantId, queue)
  }
  ctx.effect(() => {
    desk.onHeld = (...patch) => ctx.emit('lending/patch-held', ...patch)
    recovery = sandbox.start().then(() => {
      if (disposed) return
      desk.recover()
      for (const { ref, holder, issuer } of desk.queuedBundles()) dispatch(ref, holder, issuer)
    }).catch(error => {
      ctx.get('log')?.error('io.step', 'lending sandbox recovery', error, { expected: true })
    })
    return async () => {
      disposed = true
      desk.onHeld = undefined
      await Promise.allSettled([sandbox.dispose(), ...[...dispatches.values()].map(queue => queue.tail)])
    }
  })
  ctx.effect(() => register((request, response, access) => listenAtDesk(desk, request, response, access, dispatch)))
  ctx.inject(['db'], scope => { scope.plugin(LendingBorrower, { dataDir: scope.db.dataDir }) })
  ctx.on('lending/notice', (_seat, notice) => { if (notice === 'ended') desk.stopEndedGrants() })
}

async function listenAtDesk(desk: LendingDesk, request: IncomingMessage, response: ServerResponse,
  access: () => DeskAccess | undefined, dispatch: (ref: LendingTaskRef, holder: string, issuer: string) => void): Promise<void> {
  const reply = (status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
  }
  if (request.method !== 'POST') return reply(405, { error: 'Use POST for the lending desk.' })

  const chunks: Buffer[] = []
  let length = 0
  try {
    const bundleGrant = request.headers[BUNDLE_GRANT_HEADER]
    let limit = MAX_CALL_BYTES
    if (bundleGrant !== undefined) {
      const allowed = access()
      const peer = allowed?.borrower()
      if (allowed === undefined || peer === undefined || typeof bundleGrant !== 'string' || !/^[a-f\d-]{36}$/.test(bundleGrant)) {
        return reply(403, { error: 'A linked borrower and lending grant are required.' })
      }
      limit += encodedArtifactBytes(desk.bundleLimit(bundleGrant, thumbprintOf(peer.key), allowed.issuer))
    }
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > limit) {
        response.setHeader('connection', 'close')
        return reply(413, { error: 'The lending call is too large.' })
      }
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    let call: Record<string, unknown>
    try { call = objectOf(JSON.parse(body.toString('utf8'))) } catch {
      return reply(400, { error: 'Send a JSON lending call.' })
    }
    const { method } = call
    if (typeof method !== 'string' || (method !== 'lend.offer' && method !== 'lend.request' && !taskMethods.has(method))) {
      return reply(403, { error: 'This call is not available at the lending desk.' })
    }
    let args: Record<string, unknown>
    try { args = objectOf(call.args) } catch {
      return reply(400, { error: 'Send the lending call arguments as a JSON object.' })
    }
    if (bundleGrant !== undefined && (method !== 'lend.submit' || args.grantId !== bundleGrant || args.bundle === undefined)) {
      return reply(403, { error: 'The bundle grant must match the signed submission.' })
    }
    const allowed = access()
    if (allowed === undefined) return reply(403, { error: 'The lending desk needs an encrypted link.' })
    if (method === 'lend.offer') {
      const offer = allowed.offer(args.invitation)
      if (offer === undefined || offer.limits.until <= Date.now()) return reply(403, { error: 'A current lending invitation is required.' })
      return reply(200, { result: offer })
    }
    const peer = allowed.borrower()
    const proof = peer === undefined ? undefined : signedBy(request.headers[PROOF_HEADER], peer.key, PROOF)
    if (peer === undefined || proof?.aud !== allowed.issuer || proof.digest !== digest(body)
      || typeof proof.at !== 'number' || !Number.isSafeInteger(proof.at) || Math.abs(Date.now() - proof.at) > 120_000) {
      return reply(403, { error: 'A current signature from the linked borrower is required.' })
    }
    if (method === 'lend.request') {
      const offer = peer.offer()
      if (offer === undefined) return reply(403, { error: 'Join with a current lending invitation before requesting a grant.' })
      return reply(200, { result: desk.request(peer.id, offer, args, linkNetwork(request.socket.remoteAddress ?? '')) })
    }
    const holder = thumbprintOf(peer.key)
    if (method === 'lend.submit') {
      const status = desk.call(method, args, holder, allowed.issuer)
      if (status.state === 'queued' && typeof args.bundle === 'string') dispatch(status, holder, allowed.issuer)
      return reply(200, { result: status })
    }
    return reply(200, { result: desk.call(method as TaskMethod, args, holder, allowed.issuer) })
  } catch (error) {
    if (response.destroyed) return
    if (error instanceof DeskRefusal) return reply(403, { error: error.message })
    reply(500, { error: 'The lending desk could not complete the call.' })
  }
}

/** Call the desk on the existing link's encrypted address with the lender's pinned identity. */
export async function callLendingDesk<M extends keyof LendingDeskCalls>(
  link: DeskLink, method: M, args: LendingDeskCalls[M]['args'], grant?: LendingGrant, signal?: AbortSignal,
): Promise<LendingDeskCalls[M]['result']> {
  signal?.throwIfAborted()
  const url = new URL(LENDING_PATH, link.address)
  if (url.protocol !== 'https:') throw new Error('The lending desk needs an encrypted link.')
  const expected = statusMethods.has(method) && 'grantId' in args && 'taskId' in args && 'counter' in args
    ? { grantId: args.grantId, taskId: args.taskId, counter: args.counter } : undefined
  if (statusMethods.has(method) && expected === undefined) throw new Error('A task ID and claim counter are required.')
  if (method === 'lend.submit') requireSubmissionGrant(link, grant, expected?.grantId)
  if (grant !== undefined && method === 'lend.result'
    && (!('grantId' in args) || grant.id !== args.grantId || !verifiesLendingGrant(grant, link.lender))) {
    throw new Error('A matching lending grant is required to download the patch.')
  }
  const agent = new PinnedLinkAgent(link.lender)
  const body = JSON.stringify({ method, args })
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (method === 'lend.submit' && 'bundle' in args && 'grantId' in args) headers[BUNDLE_GRANT_HEADER] = args.grantId
  if (link.borrower !== undefined) {
    headers.authorization = 'Bearer ' + link.borrower.token
    headers[PROOF_HEADER] = link.borrower.key.sign(PROOF, { aud: thumbprintOf(link.lender), digest: digest(body), at: Date.now() })
  }
  try {
    const maxPatchBytes = method === 'lend.result' && 'grantId' in args && grant?.id === args.grantId
      && grant.issuer === thumbprintOf(link.lender) && grant.holder === link.borrower?.key.thumbprint
      ? grant.limits.maxPatchBytes : undefined
    const answer = await pinnedPost(url, agent, headers, body, undefined,
      maxPatchBytes === undefined ? undefined : encodedArtifactBytes(maxPatchBytes) + 8192, signal)
    if (answer.status === 404 || answer.status === 405) throw new Error(LENDING_NOT_SUPPORTED)
    const message = objectOf(await answer.json())
    if (!answer.ok) throw new Error(typeof message.error === 'string' ? message.error : 'The lending call failed.')
    if (expected !== undefined) {
      const status = objectOf(message.result)
      if (status.grantId !== expected.grantId || status.taskId !== expected.taskId || status.counter !== expected.counter) {
        throw new Error('The lending desk answered for a different task or claim.')
      }
      const state = LENDING_TASK_STATES.find(state => state === status.state)
      const { renewedAt } = status
      if (state === undefined || (renewedAt !== undefined && (typeof renewedAt !== 'number' || !Number.isSafeInteger(renewedAt) || renewedAt < 1))) {
        throw new Error('The lending desk returned an invalid task status.')
      }
      const questions: { id: string; kind: 'asked' | 'answered' }[] = []
      if (status.questions !== undefined) {
        if (!Array.isArray(status.questions)) throw new Error('The lending desk returned invalid question events.')
        for (const value of status.questions) {
          const { id, kind } = objectOf(value)
          if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id) || (kind !== 'asked' && kind !== 'answered')) {
            throw new Error('The lending desk returned an invalid question event.')
          }
          questions.push({ id, kind })
        }
      }
      return { ...expected, state, ...(renewedAt === undefined ? {} : { renewedAt }),
        ...(questions.length ? { questions } : {}) } as LendingDeskCalls[M]['result']
    }
    if (method === 'lend.result' && message.result === 'not built yet') return null as LendingDeskCalls[M]['result']
    if (method === 'lend.result' && message.result !== null) {
      const { patch, unfinished, receipt } = objectOf(message.result)
      if (typeof patch !== 'string' || typeof unfinished !== 'boolean') throw new Error('The lending patch response is invalid.')
      const bytes = Buffer.from(patch, 'base64')
      if (bytes.toString('base64') !== patch) throw new Error('The lending patch response is invalid.')
      if (maxPatchBytes === undefined || grant === undefined) throw new Error('A lending grant is required to download the patch.')
      if (bytes.length > maxPatchBytes) throw new Error('The patch exceeds the grant’s patch limit.')
      if (receipt !== undefined) {
        const { grantId, taskId, counter } = args as LendingTaskRef
        verifiedPatchReceipt(receipt, grant, { grantId, taskId, counter }, bytes)
      }
    }
    return message.result as LendingDeskCalls[M]['result']
  } finally {
    agent.destroy()
  }
}

/** Scan the base tree before opening the link or serializing the bundle. */
export async function submitLendingTask(link: DeskLink, grant: LendingGrant,
  task: Pick<LendingDeskCalls['lend.submit']['args'], 'taskId' | 'counter' | 'text' | 'acceptance' | 'notes'>,
  repository: string, base: string): Promise<LendingDeskCalls['lend.submit']['result']> {
  const submission = { ...task, grantId: grant.id }
  requireSubmissionGrant(link, grant, submission.grantId)
  const { bytes, ...metadata } = await createLendingBundle(repository, base, grant.limits.maxBundleBytes)
  return callLendingDesk(link, 'lend.submit', { ...submission, ...metadata, bundle: bytes.toString('base64') }, grant)
}

export function notifyHeldLendingPatches(ctx: Context, desk: LendingDesk, window: BrowserWindow,
  dialog: Pick<Dialog, 'showMessageBox' | 'showSaveDialog' | 'showOpenDialog'>): () => void {
  const present: NonNullable<LendingDesk['onHeld']> = (ref, issuer, reason) => {
    if (window.isDestroyed()) return
    const review = async () => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Lending patch held', message: `Patch held for ${ref.taskId}`, detail: reason,
        buttons: ['Keep held', 'Save for review…', 'Return edited patch…'], defaultId: 0, cancelId: 0,
      })
      if (window.isDestroyed()) return
      if (response === 1) {
        const { filePath } = await dialog.showSaveDialog(window, { defaultPath: ref.taskId + '.patch' })
        if (filePath) {
          await writeFile(filePath, await desk.reviewPatch(ref, issuer), { mode: 0o600 })
          present(ref, issuer, reason)
        }
      } else if (response === 2) {
        const { filePaths: [path] } = await dialog.showOpenDialog(window, { properties: ['openFile'] })
        if (path) await desk.reviewPatch(ref, issuer, await readFile(path))
      }
    }
    void review().catch(error => {
      if (!window.isDestroyed()) dialog.showMessageBox(window, {
        type: 'warning', message: 'The lending patch is still held.', detail: (error as Error).message,
      }).catch(failure => ctx.get('log')?.error('app.notify', 'Held lending patch', failure, { expected: true }))
    })
  }
  const stop = ctx.on('lending/patch-held', present)
  for (const patch of desk.heldPatches()) present(...patch)
  return stop
}
