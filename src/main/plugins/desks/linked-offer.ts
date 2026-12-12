import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LinkPermission, Task } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, LINKED_DESK_HANDOFF_OFFER } from '../../../shared/desk-handoff'
import type { DeskHandoffView, LinkedDeskHandoffClaim, LinkedDeskOffer, LinkedDeskOfferDecision, LinkedDeskOfferDecisionReceipt, LinkedDeskOfferDraft, LinkedDeskOfferReceipt, LinkedDeskOfferResult } from '../../../shared/desk-handoff'
import { readReviewCheckRef, type ReviewCheckRef } from '../../../shared/review-criterion-evidence'
import { readReviewFileRef, savedReviewFile, type ReviewFileRef } from '../../../shared/folder-delivery'
import { nextOwnerCounter } from '../../../shared/routing'
import { hasUnseen } from '../../../shared/unseen'
import { field } from '../../core/json'
import { readJson, writeJson } from '../../core/store'
import { linkCall, linkGrants, taskInPermission } from '../../link-permission'
import { requireDeskHandoffQuota } from './handoff-quota'
import { handoffOutputFiles, readHandoffOutputFile } from './handoff-output'
import { verifyLinkedHandoff } from './linked-handoff'

const PROOF_MS = 60_000
const HOLD_MS = 30 * 60_000
const MAX_OFFERS = 24
const proofSecret = randomBytes(32)
const sha = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const proofMac = (key: string, until: number, grant: LinkPermission) => createHmac('sha256', proofSecret)
  .update(JSON.stringify([key, until, grant])).digest()

export function linkedOfferProof(key: string, grant: LinkPermission) {
  const until = Date.now() + PROOF_MS
  return { until, mac: proofMac(key, until, grant).toString('hex') }
}

export function readLinkedOfferDraft(input: unknown): LinkedDeskOfferDraft {
  const read = (key: 'brief' | 'acceptance') => {
    const value = field(input, key)
    if (typeof value !== 'string' || !value.trim() || value.length > DESK_HANDOFF_LIMITS[key] || hasUnseen(value)) {
      throw new Error('Enter the linked handoff brief and acceptance criteria.')
    }
    return value.trim()
  }
  const tokenBudget = field(input, 'tokenBudget')
  if (tokenBudget !== undefined && (typeof tokenBudget !== 'number' || !Number.isSafeInteger(tokenBudget)
    || tokenBudget < 1 || tokenBudget > DESK_HANDOFF_LIMITS.tokenBudget)) throw new Error('Enter a valid handoff token budget.')
  const outputFile = readHandoffOutputFile(field(input, 'outputFile'))
  const check = field(input, 'reviewCheck')
  const reviewCheck = readReviewCheckRef(check)
  if (check !== undefined && reviewCheck === undefined) throw new Error('Choose a saved check from this task’s Review evidence.')
  const file = field(input, 'reviewFile')
  const reviewFile = readReviewFileRef(file)
  if (file !== undefined && reviewFile === undefined) throw new Error('Choose a saved delivery file from this task.')
  return { brief: read('brief'), acceptance: read('acceptance'), ...(typeof tokenBudget === 'number' ? { tokenBudget } : {}),
    ...(outputFile === undefined ? {} : { outputFile }), ...(reviewCheck === undefined ? {} : { reviewCheck }),
    ...(reviewFile === undefined ? {} : { reviewFile }) }
}

export function linkedOfferId(projectId: string, owner: string, receiver: string, claim: LinkedDeskHandoffClaim): string {
  return sha(['linked-desk-offer-v1', projectId, owner, receiver, claim.taskId, claim.runId, claim.attemptId, claim.ownerCounter, claim.seatId, claim.agentId])
}

type Attachment<Ref> = { computer: string; claim: LinkedDeskHandoffClaim; ref: Ref }
type AttachedCheck = Attachment<ReviewCheckRef>
type HeldOffer = LinkedDeskOfferReceipt & {
  digest: string
  body?: LinkedDeskOfferDraft & { nodeId: string; claim: LinkedDeskHandoffClaim }
  decisionReceipt?: LinkedDeskOfferDecisionReceipt
  acceptedCheck?: AttachedCheck
  acceptedFile?: Attachment<ReviewFileRef>
  preparation?: Pick<LinkedDeskOfferDecisionReceipt, 'runId' | 'seatId' | 'decidedAt'>
}
const offerFile = (ctx: Context, projectId: string, taskId: string) => join(ctx.db.dataDir, 'desk-linked-offers', sha([projectId, taskId]) + '.json')

type FollowUpLocator = { sourceTaskId: string; offerId: string }
const followUpFile = (ctx: Context, projectId: string, taskId: string) =>
  join(ctx.db.dataDir, 'desk-linked-offers', 'follow-ups', sha([projectId, taskId]) + '.json')

function followUpIdentity(projectId: string, taskId: string, offer: HeldOffer) {
  const key = ['linked-desk-follow-up-v1', projectId, taskId, offer.id]
  return { taskId: sha(key).slice(0, 32), fingerprint: sha([...key, offer.digest]) }
}

function settle(record: HeldOffer, decisionReceipt: LinkedDeskOfferDecisionReceipt): HeldOffer {
  const body = record.body
  const acceptedCheck = decisionReceipt.decision === 'accepted' && body?.reviewCheck !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewCheck } : undefined
  const acceptedFile = decisionReceipt.decision === 'accepted' && body?.reviewFile !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewFile } : undefined
  return { ...record, body: undefined, preparation: undefined, decisionReceipt,
    ...(acceptedCheck === undefined ? {} : { acceptedCheck }), ...(acceptedFile === undefined ? {} : { acceptedFile }) }
}

export function readLinkedOffers(ctx: Context, projectId: string, taskId: string): HeldOffer[] {
  const file = offerFile(ctx, projectId, taskId)
  const held = readJson(file, []) as HeldOffer[]
  if (!Array.isArray(held) || held.length > MAX_OFFERS) throw new Error('The held Desk proposals could not be read.')
  const settled = held.map(record => {
    if (!record.preparation) return record
    // A local task creation can have committed before the offer file was settled.
    const identity = followUpIdentity(projectId, taskId, record)
    if (ctx.projects.taskCreationFingerprint(projectId, identity.taskId) !== identity.fingerprint) return record
    const taskCode = ctx.projects.task(identity.taskId, projectId)?.code
    const decisionReceipt: LinkedDeskOfferDecisionReceipt = { id: record.id, ...record.preparation, decision: 'accepted',
      followUp: { taskId: identity.taskId, ...(taskCode === undefined ? {} : { taskCode }) } }
    return settle(record, decisionReceipt)
  })
  if (settled.some((record, index) => record !== held[index])) writeJson(file, settled)
  return settled
}

function currentBody(ctx: Context, projectId: string, taskId: string, record: HeldOffer): HeldOffer['body'] {
  const { body } = record
  if (!body || record.decisionReceipt || body.claim.taskId !== taskId || Date.now() >= record.expiresAt) return undefined
  const { nodeId, claim } = body
  const grant = linkGrants.get(ctx.root)?.(nodeId)
  if (!grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_OFFER, [projectId, claim]).allowed) return undefined
  try { verifyLinkedHandoff(ctx, projectId, nodeId, claim); return body }
  catch { return undefined }
}

function currentAcceptedAttachment<Ref>(ctx: Context, projectId: string, taskId: string, record: HeldOffer, attachment: Attachment<Ref> | undefined) {
  if (attachment === undefined || record.decisionReceipt?.decision !== 'accepted' || attachment.claim.taskId !== taskId) return undefined
  const { computer, claim } = attachment
  const grant = linkGrants.get(ctx.root)?.(computer)
  if (!grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_OFFER, [projectId, claim]).allowed) return undefined
  try {
    const target = verifyLinkedHandoff(ctx, projectId, computer, claim, 'accepted')
    if (linkedOfferId(projectId, computer, target.nodeId, target.claim) === record.id) return attachment
  } catch { /* The recorded decision remains visible when evidence cannot be opened. */ }
}

function attachmentRequest<Ref>({ computer, ref, claim }: Attachment<Ref>) {
  const { ownerCounter, policy, seatId, agentId } = claim
  return { computer, request: { ref, deskHandoff: { ownerCounter: ownerCounter ?? null, policy, seatId, agentId } } }
}

export function linkedOfferCheck(ctx: Context, projectId: string, taskId: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || ctx.get('projects')?.task(taskId, projectId)?.projectId !== projectId) return undefined
  const record = readLinkedOffers(ctx, projectId, taskId).find(offer => offer.id === id)
  if (!record) return undefined
  const accepted = currentAcceptedAttachment(ctx, projectId, taskId, record, record.acceptedCheck)
  if (accepted !== undefined) return attachmentRequest(accepted)
  const body = currentBody(ctx, projectId, taskId, record)
  if (body?.reviewCheck !== undefined) return { computer: body.nodeId, request: body.reviewCheck }
}

function offerFileAttachment(ctx: Context, projectId: string, taskId: string, record: HeldOffer, body: HeldOffer['body']) {
  const accepted = currentAcceptedAttachment(ctx, projectId, taskId, record, record.acceptedFile)
  const computer = accepted?.computer ?? body?.nodeId
  const claim = accepted?.claim ?? body?.claim
  const ref = readReviewFileRef(accepted?.ref ?? body?.reviewFile)
  if (!computer || !claim || ref === undefined) return undefined
  const task = ctx.projects.task(taskId, projectId)
  const share = ctx.nodes.sharingFrom(computer)
  const node = ctx.nodes.list().find(node => node.id === computer)
  if (!task || !share || node?.encrypted !== true || node.permissionEnded != null
    || !taskInPermission(share, task) || !savedReviewFile(task, ref, computer)) return undefined
  return { computer, claim, ref }
}

export function linkedOfferReviewFile(ctx: Context, projectId: string, taskId: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || ctx.get('projects')?.task(taskId, projectId)?.projectId !== projectId) return undefined
  const record = readLinkedOffers(ctx, projectId, taskId).find(offer => offer.id === id)
  const file = record && offerFileAttachment(ctx, projectId, taskId, record, currentBody(ctx, projectId, taskId, record))
  if (file !== undefined) return attachmentRequest(file)
}

function matchesFollowUp(projectId: string, sourceTaskId: string, record: HeldOffer, taskId: string, fingerprint: unknown): boolean {
  const { decisionReceipt, acceptedCheck } = record
  if (decisionReceipt?.decision !== 'accepted' || decisionReceipt.followUp?.taskId !== taskId
    || decisionReceipt.id !== record.id || !acceptedCheck || acceptedCheck.claim.taskId !== sourceTaskId
    || decisionReceipt.runId !== acceptedCheck.claim.runId || decisionReceipt.seatId !== acceptedCheck.claim.seatId) return false
  const identity = followUpIdentity(projectId, sourceTaskId, record)
  return identity.taskId === taskId && identity.fingerprint === fingerprint
}

function recoverFollowUpLocator(ctx: Context, projectId: string, taskId: string, fingerprint: unknown): FollowUpLocator | undefined {
  // Previous versions wrote only the source record. Look for it on this project, never in other projects' offer files.
  for (const source of ctx.projects.board(projectId)) {
    if (source.id === taskId || source.projectId !== projectId) continue
    try {
      const record = readLinkedOffers(ctx, projectId, source.id).find(offer => matchesFollowUp(projectId, source.id, offer, taskId, fingerprint))
      if (record !== undefined) {
        const locator = { sourceTaskId: source.id, offerId: record.id }
        writeJson(followUpFile(ctx, projectId, taskId), locator)
        return locator
      }
    } catch { /* One unavailable source does not hide another source's accepted check. */ }
  }
}

/** Find the authorized historical request for this exact locally created follow-up. No evidence is read here. */
export function linkedFollowUpCheck(ctx: Context, task: Task) {
  const { id, projectId, agentId } = task
  const self = ctx.nodes.self().id
  if (!/^[a-f0-9]{32}$/.test(id) || !agentId || task.ownerNode !== self || task.pin?.nodeId !== self || task.pin.agentId !== agentId) return
  const current = ctx.projects.task(id, projectId)
  if (current?.projectId !== projectId || current.ownerNode !== self
    || current.ownerCounter !== nextOwnerCounter() || current.agentId !== agentId
    || current.pin?.nodeId !== self || current.pin.agentId !== agentId) return
  const fingerprint = ctx.projects.taskCreationFingerprint(projectId, id)
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return

  try {
    const saved = readJson(followUpFile(ctx, projectId, id), undefined)
    const locator = saved === undefined ? recoverFollowUpLocator(ctx, projectId, id, fingerprint) : saved
    const sourceTaskId = field(locator, 'sourceTaskId'), offerId = field(locator, 'offerId')
    if (typeof sourceTaskId !== 'string' || sourceTaskId === id || typeof offerId !== 'string' || !/^[a-f0-9]{64}$/.test(offerId)) return
    const source = ctx.projects.task(sourceTaskId, projectId)
    if (source?.projectId !== projectId) return
    const record = readLinkedOffers(ctx, projectId, sourceTaskId)
      .find(offer => offer.id === offerId && matchesFollowUp(projectId, sourceTaskId, offer, id, fingerprint))
    const accepted = record && currentAcceptedAttachment(ctx, projectId, sourceTaskId, record, record.acceptedCheck)
    const ref = readReviewCheckRef(accepted?.ref)
    if (accepted?.claim.agentId === agentId && ref !== undefined) {
      return { sourceTaskId, ...attachmentRequest({ ...accepted, ref }) }
    }
  } catch { /* The saved check is optional when local evidence cannot be verified. */ }
}

export function linkedOffersView(ctx: Context, projectId: string, taskId: string): Pick<DeskHandoffView, 'linkedOffers' | 'linkedDecisions'> {
  const file = offerFile(ctx, projectId, taskId)
  const held = readLinkedOffers(ctx, projectId, taskId)
  const pending: LinkedDeskOffer[] = []
  const decisions: NonNullable<DeskHandoffView['linkedDecisions']> = []
  const remaining = held.map(record => {
    const { body, decisionReceipt, id, receivedAt, expiresAt } = record
    if (decisionReceipt) {
      const check = currentAcceptedAttachment(ctx, projectId, taskId, record, record.acceptedCheck)
      const file = offerFileAttachment(ctx, projectId, taskId, record, undefined)
      decisions.push({ ...decisionReceipt, ...(check === undefined ? {} : { reviewCheckComputer: check.computer }),
        ...(file === undefined ? {} : { reviewFile: file.ref }) })
    }
    if (!body) return record
    const allowed = currentBody(ctx, projectId, taskId, record)
    if (!allowed) return { ...record, body: undefined, preparation: undefined }
    const { nodeId, claim, reviewCheck, reviewFile: _reviewFile, ...draft } = allowed
    const file = offerFileAttachment(ctx, projectId, taskId, record, allowed)
    pending.push({ id, receivedAt, expiresAt, ...draft, seatId: claim.seatId,
      ...(reviewCheck === undefined ? {} : { reviewCheckComputer: nodeId }), ...(file === undefined ? {} : { reviewFile: file.ref }) })
    return record
  })
  if (remaining.some((record, index) => record !== held[index])) writeJson(file, remaining)
  return { ...(pending.length ? { linkedOffers: pending } : {}), ...(decisions.length ? { linkedDecisions: decisions } : {}) }
}

export function decideLinkedOffer(ctx: Context, projectId: string, taskId: string, id: string,
  action: LinkedDeskOfferDecision | 'prepare'): LinkedDeskOfferDecisionReceipt {
  const task = ctx.projects.task(taskId, projectId)
  if (!/^[a-f0-9]{64}$/.test(id) || task?.projectId !== projectId) {
    throw new Error('Choose a linked Desk proposal on this task.')
  }
  const held = readLinkedOffers(ctx, projectId, taskId)
  const offer = held.find(record => record.id === id)
  const decision = action === 'prepare' ? 'accepted' : action
  if (offer?.decisionReceipt) {
    if (offer.decisionReceipt.decision !== decision || action === 'prepare' && !offer.decisionReceipt.followUp) {
      throw new Error('This linked Desk proposal already has a decision.')
    }
    return offer.decisionReceipt
  }
  const body = offer && currentBody(ctx, projectId, taskId, offer)
  const save = (record: HeldOffer) => writeJson(offerFile(ctx, projectId, taskId), held.map(each => each === offer ? record : each))
  if (!offer || !body) {
    if (offer?.body) save({ ...offer, body: undefined, preparation: undefined })
    throw new Error('This linked Desk proposal expired or its authority changed.')
  }
  const reference = { runId: body.claim.runId, seatId: body.claim.seatId, decidedAt: Date.now() }
  if (action === 'prepare') {
    const recipient = ctx.bots.get(body.claim.agentId)
    if (!recipient || ctx.projects.boardColumns(projectId)) throw new Error('This Desk cannot create a follow-up for the selected seat.')
    if (!ctx.projects.readyFolder(projectId)) throw new Error(ctx.projects.folderWait(projectId))
    requireDeskHandoffQuota(ctx, recipient, body.tokenBudget)
    const files = handoffOutputFiles(ctx, projectId, body.outputFile)
    const identity = followUpIdentity(projectId, taskId, offer)
    save({ ...offer, preparation: offer.preparation ?? reference })
    if (body.reviewCheck !== undefined) {
      writeJson(followUpFile(ctx, projectId, identity.taskId), { sourceTaskId: taskId, offerId: id } satisfies FollowUpLocator)
    }
    ctx.projects.createTask({
      projectId, name: `Follow up ${task.code ?? task.name} with ${recipient.name}`, prompt: body.brief, acceptance: body.acceptance, files,
      agentId: recipient.id, ownerNode: ctx.nodes.self().id, status: 'Backlog', holdForStart: true, pin: true,
    }, { kind: 'person' }, identity)
    const settled = readLinkedOffers(ctx, projectId, taskId).find(record => record.id === id)?.decisionReceipt
    if (!settled?.followUp) throw new Error('Could not confirm the prepared follow-up. Open the proposal again.')
    return settled
  }
  const receipt = { id, ...reference, decision }
  save(settle(offer, receipt))
  return receipt
}

function requireOfferProof(key: string, proof: unknown, grant: LinkPermission, now: number): void {
  const until = field(proof, 'until')
  const mac = field(proof, 'mac')
  if (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= now || until > now + PROOF_MS
    || typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(proofMac(key, until, grant), Buffer.from(mac, 'hex'))) {
    throw new Error('Verify the connected Desk seat again.')
  }
}

export function readLinkedOfferResult(value: unknown, id: string, claim: LinkedDeskHandoffClaim): LinkedDeskOfferResult {
  const status = field(value, 'status')
  if (field(value, 'id') !== id) throw new Error('The linked computer returned a different Desk proposal.')
  if (status === 'pending' || status === 'unavailable') return { id, status }
  const receipt = field(value, 'receipt')
  const decision = field(receipt, 'decision')
  const decidedAt = field(receipt, 'decidedAt')
  if (status !== 'decided' || field(receipt, 'id') !== id || field(receipt, 'runId') !== claim.runId
    || field(receipt, 'seatId') !== claim.seatId || (decision !== 'accepted' && decision !== 'declined')
    || typeof decidedAt !== 'number' || !Number.isSafeInteger(decidedAt) || decidedAt < 0) {
    throw new Error('The linked computer did not return an exact Desk decision.')
  }
  return { id, status, receipt: { id, runId: claim.runId, seatId: claim.seatId, decision, decidedAt } }
}

export function linkedOfferResult(ctx: Context, projectId: string, peer: string, input: unknown, proof: unknown, id: string,
  grant: LinkPermission): LinkedDeskOfferResult {
  const { key, claim, nodeId } = verifyLinkedHandoff(ctx, projectId, peer, input)
  requireOfferProof(key, proof, grant, Date.now())
  if (linkedOfferId(projectId, peer, nodeId, claim) !== id) throw new Error('Choose the linked Desk proposal for this attempt.')
  const held = readLinkedOffers(ctx, projectId, claim.taskId)
  const saved = held.find(record => record.id === id)
  if (saved?.decisionReceipt) return readLinkedOfferResult({ id, status: 'decided', receipt: saved.decisionReceipt }, id, claim)
  if (saved && currentBody(ctx, projectId, claim.taskId, saved)) return { id, status: 'pending' }
  if (saved?.body) writeJson(offerFile(ctx, projectId, claim.taskId), held.map(record => record === saved ? { ...record, body: undefined, preparation: undefined } : record))
  return { id, status: 'unavailable' }
}

export function holdLinkedOffer(ctx: Context, projectId: string, peer: string, input: unknown, proof: unknown, draft: unknown,
  grant: LinkPermission): LinkedDeskOfferReceipt {
  const { key, claim, nodeId } = verifyLinkedHandoff(ctx, projectId, peer, input)
  const now = Date.now()
  requireOfferProof(key, proof, grant, now)
  const offer = readLinkedOfferDraft(draft)
  const id = linkedOfferId(projectId, peer, nodeId, claim)
  const fingerprint = sha([key, offer])
  const records = readLinkedOffers(ctx, projectId, claim.taskId)
  const saved = records.find(each => each.id === id)
  if (saved) {
    if (saved.digest !== fingerprint) throw new Error('This attempt and seat already have a different held proposal.')
    return { id, receivedAt: saved.receivedAt, expiresAt: saved.expiresAt }
  }
  if (records.length >= MAX_OFFERS) throw new Error('This task already holds its full linked proposal history.')
  const receipt = { id, receivedAt: now, expiresAt: now + HOLD_MS }
  writeJson(offerFile(ctx, projectId, claim.taskId), [...records, {
    ...receipt, digest: fingerprint, body: { ...offer, nodeId: peer, claim },
  }])
  return receipt
}
