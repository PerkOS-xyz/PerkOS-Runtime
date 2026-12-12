import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { LinkPermission, Project, Task } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, LINKED_DESK_HANDOFF_OFFER } from '../../../shared/desk-handoff'
import type { DeskHandoffView, LinkedDeskFollowUpTarget, LinkedDeskHandoffClaim, LinkedDeskOffer, LinkedDeskOfferDecision, LinkedDeskOfferDecisionReceipt, LinkedDeskOfferDraft, LinkedDeskOfferReceipt, LinkedDeskOfferResult } from '../../../shared/desk-handoff'
import { readReviewCaptureRef, readReviewCheckRef, readReviewDiffRef, reviewCaptureLink, reviewDiffLink, type ReviewCaptureRef, type ReviewCheckRef, type ReviewDiffRef } from '../../../shared/review-criterion-evidence'
import { protectedPath, readReviewFileRef, savedReviewFile, type ReviewFileRef } from '../../../shared/folder-delivery'
import { nextOwnerCounter } from '../../../shared/routing'
import { hasUnseen } from '../../../shared/unseen'
import { field } from '../../core/json'
import { readJson, writeJson } from '../../core/store'
import { linkCall, linkGrants, taskInPermission } from '../../link-permission'
import { requireDeskHandoffQuota } from './handoff-quota'
import { handoffOutputFiles, readHandoffOutputFile } from './handoff-output'
import { localFollowUpDestination, verifyLinkedHandoff } from './linked-handoff'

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
  const diff = field(input, 'reviewDiff')
  const reviewDiff = readReviewDiffRef(diff)
  if (diff !== undefined && reviewDiff === undefined) throw new Error('Choose a saved diff from this task’s Review evidence.')
  const capture = field(input, 'reviewCapture')
  const reviewCapture = readReviewCaptureRef(capture)
  if (capture !== undefined && reviewCapture === undefined) throw new Error('Choose a saved screenshot from this task’s Review evidence.')
  if ([reviewFile, reviewDiff, reviewCapture].filter(Boolean).length > 1) throw new Error('Choose one saved attachment for this Desk proposal.')
  return { brief: read('brief'), acceptance: read('acceptance'), ...(typeof tokenBudget === 'number' ? { tokenBudget } : {}),
    ...(outputFile === undefined ? {} : { outputFile }), ...(reviewCheck === undefined ? {} : { reviewCheck }),
    ...(reviewFile === undefined ? {} : { reviewFile }), ...(reviewDiff === undefined ? {} : { reviewDiff }),
    ...(reviewCapture === undefined ? {} : { reviewCapture }) }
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
  acceptedDiff?: Attachment<ReviewDiffRef>
  acceptedCapture?: Attachment<ReviewCaptureRef>
  preparation?: Pick<LinkedDeskOfferDecisionReceipt, 'runId' | 'seatId' | 'decidedAt'> & { destination?: LinkedDeskFollowUpTarget }
  acceptedDestination?: LinkedDeskFollowUpTarget
}
const offerFile = (ctx: Context, projectId: string, taskId: string) => join(ctx.db.dataDir, 'desk-linked-offers', sha([projectId, taskId]) + '.json')

type FollowUpLocator = { sourceTaskId: string; offerId: string; sourceProjectId?: string }
const followUpFile = (ctx: Context, projectId: string, taskId: string) =>
  join(ctx.db.dataDir, 'desk-linked-offers', 'follow-ups', sha([projectId, taskId]) + '.json')

function followUpIdentity(projectId: string, taskId: string, offer: HeldOffer, destination = offer.acceptedDestination ?? offer.preparation?.destination) {
  const key = ['linked-desk-follow-up-v1', projectId, taskId, offer.id]
  if (destination !== undefined) key.push(destination.projectId, destination.seatId, destination.key)
  return { taskId: sha(key).slice(0, 32), fingerprint: sha([...key, offer.digest]) }
}

function followUpTarget(value: unknown): LinkedDeskFollowUpTarget | undefined {
  if (value === undefined) return undefined
  const projectId = field(value, 'projectId'), seatId = field(value, 'seatId'), key = field(value, 'key')
  if (typeof projectId === 'string' && projectId.length <= 160 && typeof seatId === 'string' && seatId.length <= 160
    && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) return { projectId, seatId, key }
  throw new Error('Choose a current Desk for this follow-up.')
}

function eligibleTarget(ctx: Context, source: Project, claim: LinkedDeskHandoffClaim, target: LinkedDeskFollowUpTarget) {
  const project = ctx.projects.project(target.projectId)
  const candidate = project && localFollowUpDestination(ctx, source, project, claim)
  return candidate?.seatId === target.seatId && candidate.key === target.key
}

function settle(record: HeldOffer, decisionReceipt: LinkedDeskOfferDecisionReceipt): HeldOffer {
  const body = record.body
  const acceptedCheck = decisionReceipt.decision === 'accepted' && body?.reviewCheck !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewCheck } : undefined
  const acceptedFile = decisionReceipt.decision === 'accepted' && body?.reviewFile !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewFile } : undefined
  const acceptedDiff = decisionReceipt.decision === 'accepted' && body?.reviewDiff !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewDiff } : undefined
  const acceptedCapture = decisionReceipt.decision === 'accepted' && body?.reviewCapture !== undefined
    ? { computer: body.nodeId, claim: body.claim, ref: body.reviewCapture } : undefined
  const acceptedDestination = decisionReceipt.followUp === undefined ? undefined : record.preparation?.destination
  const retained = decisionReceipt.decision === 'accepted' && decisionReceipt.followUp === undefined ? body : undefined
  return { ...record, body: retained, preparation: undefined, decisionReceipt,
    ...(acceptedCheck === undefined ? {} : { acceptedCheck }), ...(acceptedFile === undefined ? {} : { acceptedFile }),
    ...(acceptedDiff === undefined ? {} : { acceptedDiff }), ...(acceptedCapture === undefined ? {} : { acceptedCapture }),
    ...(acceptedDestination === undefined ? {} : { acceptedDestination }) }
}

export function readLinkedOffers(ctx: Context, projectId: string, taskId: string): HeldOffer[] {
  const file = offerFile(ctx, projectId, taskId)
  const held = readJson(file, []) as HeldOffer[]
  if (!Array.isArray(held) || held.length > MAX_OFFERS) throw new Error('The held Desk proposals could not be read.')
  const now = Date.now()
  const settled = held.map(record => {
    const discard = record.decisionReceipt && record.body && now >= record.expiresAt
      ? { ...record, body: undefined, preparation: undefined } : record
    if (!record.preparation) return discard
    const { destination, ...reference } = record.preparation
    // A local task creation can have committed before the offer file was settled.
    const identity = followUpIdentity(projectId, taskId, record)
    const targetId = destination?.projectId ?? projectId
    if (ctx.projects.taskCreationFingerprint(targetId, identity.taskId) !== identity.fingerprint) return discard
    const taskCode = ctx.projects.task(identity.taskId, targetId)?.code
    const projectName = destination && ctx.projects.project(targetId)?.name
    const decisionReceipt: LinkedDeskOfferDecisionReceipt = { id: record.id, ...reference, decision: 'accepted',
      followUp: { taskId: identity.taskId, ...(taskCode === undefined ? {} : { taskCode }),
        ...(destination === undefined ? {} : { projectId: targetId, projectName }) } }
    return settle(record, decisionReceipt)
  })
  if (settled.some((record, index) => record !== held[index])) writeJson(file, settled)
  return settled
}

function currentBody(ctx: Context, projectId: string, taskId: string, record: HeldOffer, preparing = false): HeldOffer['body'] {
  const { body, decisionReceipt } = record
  if (!body || body.claim.taskId !== taskId || Date.now() >= record.expiresAt) return undefined
  const { nodeId, claim } = body
  if (decisionReceipt && (!preparing || decisionReceipt.decision !== 'accepted' || decisionReceipt.followUp
    || decisionReceipt.runId !== claim.runId || decisionReceipt.seatId !== claim.seatId)) return undefined
  const grant = linkGrants.get(ctx.root)?.(nodeId)
  if (!grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_OFFER, [projectId, claim]).allowed) return undefined
  const task = decisionReceipt && ctx.projects.task(taskId, projectId)
  const exactDone = task?.status === 'Done' && task.attempt?.runId === claim.runId
    && task.attempt.attemptId === claim.attemptId && task.attempt.agentId === task.agentId
  try {
    const target = verifyLinkedHandoff(ctx, projectId, nodeId, claim, exactDone ? 'accepted' : 'pending')
    if (linkedOfferId(projectId, nodeId, target.nodeId, target.claim) === record.id) return body
  } catch { /* The receiving seat or source attempt is no longer available. */ }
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

export function retainedHandoffDiff(task: Task | undefined, ref: ReviewDiffRef, computer: string): boolean {
  if (!task || protectedPath(ref.path)) return false
  const saved = reviewDiffLink(task, ref)?.savedDiff
  return saved?.computer === computer && (saved.oldPath === undefined || !protectedPath(saved.oldPath))
}

function offerReviewAttachment<Ref>(ctx: Context, projectId: string, taskId: string, record: HeldOffer,
  body: HeldOffer['body'], attachment: Attachment<Ref> | undefined, offered: Ref | undefined, read: (value: unknown) => Ref | undefined,
  retained: (task: Task, ref: Ref, computer: string) => boolean) {
  const accepted = currentAcceptedAttachment(ctx, projectId, taskId, record, attachment)
  const computer = accepted?.computer ?? body?.nodeId
  const claim = accepted?.claim ?? body?.claim
  const ref = read(accepted?.ref ?? offered)
  if (!computer || !claim || ref === undefined) return
  const task = ctx.projects.task(taskId, projectId)
  const sharing = ctx.nodes.sharingFrom(computer)
  const node = ctx.nodes.list().find(candidate => candidate.id === computer)
  if (task && sharing && node?.encrypted === true && node.permissionEnded == null
    && taskInPermission(sharing, task) && retained(task, ref, computer)) return { computer, claim, ref }
}

function offerDiffAttachment(ctx: Context, projectId: string, taskId: string, record: HeldOffer, body: HeldOffer['body']) {
  return offerReviewAttachment(ctx, projectId, taskId, record, body, record.acceptedDiff, body?.reviewDiff, readReviewDiffRef, retainedHandoffDiff)
}

function offerCaptureAttachment(ctx: Context, projectId: string, taskId: string, record: HeldOffer, body: HeldOffer['body']) {
  return offerReviewAttachment(ctx, projectId, taskId, record, body, record.acceptedCapture, body?.reviewCapture, readReviewCaptureRef,
    (task, ref, computer) => reviewCaptureLink(task, ref)?.captureComputer === computer)
}

export function linkedOfferReviewCapture(ctx: Context, projectId: string, taskId: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || ctx.get('projects')?.task(taskId, projectId)?.projectId !== projectId) return undefined
  const record = readLinkedOffers(ctx, projectId, taskId).find(offer => offer.id === id)
  const capture = record && offerCaptureAttachment(ctx, projectId, taskId, record, currentBody(ctx, projectId, taskId, record))
  if (capture !== undefined) return attachmentRequest(capture)
}

export function linkedOfferReviewDiff(ctx: Context, projectId: string, taskId: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || ctx.get('projects')?.task(taskId, projectId)?.projectId !== projectId) return undefined
  const record = readLinkedOffers(ctx, projectId, taskId).find(offer => offer.id === id)
  const diff = record && offerDiffAttachment(ctx, projectId, taskId, record, currentBody(ctx, projectId, taskId, record))
  if (diff !== undefined) return attachmentRequest(diff)
}

function matchesFollowUp(projectId: string, sourceTaskId: string, record: HeldOffer, targetProjectId: string, taskId: string, fingerprint: unknown): boolean {
  const { decisionReceipt } = record
  if (decisionReceipt?.decision !== 'accepted' || decisionReceipt.followUp?.taskId !== taskId
    || (record.acceptedCheck === undefined && record.acceptedFile === undefined && record.acceptedDiff === undefined && record.acceptedCapture === undefined)
    || decisionReceipt.id !== record.id || (record.acceptedDestination?.projectId ?? projectId) !== targetProjectId) return false
  const identity = followUpIdentity(projectId, sourceTaskId, record)
  return identity.taskId === taskId && identity.fingerprint === fingerprint
}

function recoverFollowUpLocator(ctx: Context, projectId: string, taskId: string, fingerprint: unknown): FollowUpLocator | undefined {
  // Previous versions wrote only the source record. Look for it on this project, never in other projects' offer files.
  for (const source of ctx.projects.board(projectId)) {
    if (source.id === taskId || source.projectId !== projectId) continue
    try {
      const record = readLinkedOffers(ctx, projectId, source.id).find(offer => matchesFollowUp(projectId, source.id, offer, projectId, taskId, fingerprint))
      if (record !== undefined) {
        const locator = { sourceTaskId: source.id, offerId: record.id }
        writeJson(followUpFile(ctx, projectId, taskId), locator)
        return locator
      }
    } catch { /* One unavailable source does not hide another source's accepted check. */ }
  }
}

/** Find the authorized historical request for this exact locally created follow-up. No evidence is read here. */
export function linkedFollowUpEvidence(ctx: Context, task: Task) {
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
    const sourceProjectId = field(locator, 'sourceProjectId') ?? projectId
    if (typeof sourceTaskId !== 'string' || sourceTaskId === id || typeof offerId !== 'string' || !/^[a-f0-9]{64}$/.test(offerId)) return
    if (typeof sourceProjectId !== 'string' || ctx.projects.task(sourceTaskId, sourceProjectId)?.projectId !== sourceProjectId) return
    const record = readLinkedOffers(ctx, sourceProjectId, sourceTaskId)
      .find(offer => offer.id === offerId && matchesFollowUp(sourceProjectId, sourceTaskId, offer, projectId, id, fingerprint))
    if (record === undefined) return
    const forAgent = <Ref>(attachment: Attachment<Ref> | undefined) => {
      const claim = attachment?.claim
      const decision = record.decisionReceipt
      if (!attachment || !decision || claim?.agentId !== agentId || claim.taskId !== sourceTaskId
        || claim.runId !== decision.runId || claim.seatId !== decision.seatId) return undefined
      const destination = record.acceptedDestination
      const source = destination && ctx.projects.project(sourceProjectId)
      if (destination && (!source || !eligibleTarget(ctx, source, claim, destination))) return undefined
      return { sourceTaskId, sourceProjectId, ...attachmentRequest(attachment) }
    }
    const check = currentAcceptedAttachment(ctx, sourceProjectId, sourceTaskId, record, record.acceptedCheck)
    const ref = readReviewCheckRef(check?.ref)
    const file = offerFileAttachment(ctx, sourceProjectId, sourceTaskId, record, undefined)
    const diff = offerDiffAttachment(ctx, sourceProjectId, sourceTaskId, record, undefined)
    const capture = offerCaptureAttachment(ctx, sourceProjectId, sourceTaskId, record, undefined)
    return { check: check && ref && forAgent({ ...check, ref }), file: forAgent(file), diff: forAgent(diff), capture: forAgent(capture) }
  } catch { /* Saved evidence is optional when the attachment or permission cannot be verified. */ }
}

export function linkedFollowUpCheck(ctx: Context, task: Task) {
  return linkedFollowUpEvidence(ctx, task)?.check
}

export function linkedOffersView(ctx: Context, projectId: string, taskId: string): Pick<DeskHandoffView, 'linkedOffers' | 'linkedDecisions'> {
  const file = offerFile(ctx, projectId, taskId)
  const held = readLinkedOffers(ctx, projectId, taskId)
  const pending: LinkedDeskOffer[] = []
  const decisions: NonNullable<DeskHandoffView['linkedDecisions']> = []
  const source = ctx.projects.project(projectId)
  let projects: Project[] | undefined
  const remaining = held.map(record => {
    const { body, decisionReceipt, id, receivedAt, expiresAt } = record
    const allowed = currentBody(ctx, projectId, taskId, record, true)
    const preparing = record.preparation && (record.preparation.destination?.projectId ?? projectId)
    const destinations = allowed === undefined || source === undefined ? [] : (projects ??= ctx.projects.list()).flatMap(project => {
      if (preparing !== undefined && project.id !== preparing) return []
      const choice = localFollowUpDestination(ctx, source, project, allowed.claim)
      const chosenKey = record.preparation?.destination?.key
      return choice === undefined || (chosenKey !== undefined && choice.key !== chosenKey) ? [] : [choice]
    })
    if (decisionReceipt) {
      const check = currentAcceptedAttachment(ctx, projectId, taskId, record, record.acceptedCheck)
      const file = offerFileAttachment(ctx, projectId, taskId, record, undefined)
      const diff = offerDiffAttachment(ctx, projectId, taskId, record, undefined)
      const capture = offerCaptureAttachment(ctx, projectId, taskId, record, undefined)
      decisions.push({ ...decisionReceipt, ...(capture === undefined ? {} : { reviewCapture: capture.ref }), ...(diff === undefined ? {} : { reviewDiff: diff.ref }), ...(check === undefined ? {} : { reviewCheckComputer: check.computer }),
        ...(file === undefined ? {} : { reviewFile: file.ref }),
        ...(allowed === undefined ? {} : { preparation: { expiresAt, destinations } }) })
    } else if (allowed !== undefined) {
      const { nodeId, claim, reviewCheck, reviewFile: _reviewFile, reviewDiff: _reviewDiff, reviewCapture: _reviewCapture, ...draft } = allowed
      const file = offerFileAttachment(ctx, projectId, taskId, record, allowed)
      const diff = offerDiffAttachment(ctx, projectId, taskId, record, allowed)
      const capture = offerCaptureAttachment(ctx, projectId, taskId, record, allowed)
      pending.push({ ...(capture === undefined ? {} : { reviewCapture: capture.ref }), ...(diff === undefined ? {} : { reviewDiff: diff.ref }), id, receivedAt, expiresAt, ...draft, seatId: claim.seatId, followUpDestinations: destinations,
        ...(reviewCheck === undefined ? {} : { reviewCheckComputer: nodeId }), ...(file === undefined ? {} : { reviewFile: file.ref }) })
    }
    return body && allowed === undefined ? { ...record, body: undefined, preparation: undefined } : record
  })
  if (remaining.some((record, index) => record !== held[index])) writeJson(file, remaining)
  return { ...(pending.length ? { linkedOffers: pending } : {}), ...(decisions.length ? { linkedDecisions: decisions } : {}) }
}

export function decideLinkedOffer(ctx: Context, projectId: string, taskId: string, id: string,
  action: LinkedDeskOfferDecision | 'prepare', target?: unknown): LinkedDeskOfferDecisionReceipt {
  const selected = action === 'prepare' ? followUpTarget(target) : undefined
  const destination = selected?.projectId === projectId ? undefined : selected
  const task = ctx.projects.task(taskId, projectId)
  if (!/^[a-f0-9]{64}$/.test(id) || task?.projectId !== projectId) {
    throw new Error('Choose a linked Desk proposal on this task.')
  }
  const held = readLinkedOffers(ctx, projectId, taskId)
  const offer = held.find(record => record.id === id)
  const decision = action === 'prepare' ? 'accepted' : action
  const previous = offer?.decisionReceipt
  if (previous) {
    if (previous.decision !== decision || action === 'prepare' && previous.followUp
      && selected !== undefined && !isDeepStrictEqual(offer?.acceptedDestination, destination)) {
      throw new Error('This linked Desk proposal already has a decision.')
    }
    if (action !== 'prepare' || previous.followUp) return previous
  }
  const body = offer && currentBody(ctx, projectId, taskId, offer, action === 'prepare')
  const save = (record: HeldOffer) => writeJson(offerFile(ctx, projectId, taskId), held.map(each => each === offer ? record : each))
  if (!offer || !body) {
    if (offer?.body) save({ ...offer, body: undefined, preparation: undefined })
    throw new Error('This linked Desk proposal expired or its authority changed.')
  }
  const reference = { runId: body.claim.runId, seatId: body.claim.seatId, decidedAt: previous?.decidedAt ?? Date.now() }
  if (action === 'prepare') {
    if (previous && selected === undefined) throw new Error('Choose a current Desk for this follow-up.')
    const recipient = ctx.bots.get(body.claim.agentId)
    const source = ctx.projects.project(projectId)
    if (selected !== undefined && (!source || !eligibleTarget(ctx, source, body.claim, selected))) throw new Error('Choose a current Desk for this follow-up.')
    const targetId = destination?.projectId ?? projectId
    if (!recipient || ctx.projects.boardColumns(targetId)) throw new Error('This Desk cannot create a follow-up for the selected seat.')
    if (!ctx.projects.readyFolder(targetId)) throw new Error(ctx.projects.folderWait(targetId))
    if (offer.preparation !== undefined && !isDeepStrictEqual(offer.preparation.destination, destination)) {
      throw new Error('The original Desk is required to finish preparing this follow-up.')
    }
    requireDeskHandoffQuota(ctx, recipient, body.tokenBudget)
    const files = handoffOutputFiles(ctx, targetId, body.outputFile)
    const preparation = offer.preparation ?? { ...reference, destination }
    const identity = followUpIdentity(projectId, taskId, offer, destination)
    save({ ...offer, preparation })
    if (body.reviewCheck !== undefined || body.reviewFile !== undefined || body.reviewDiff !== undefined || body.reviewCapture !== undefined) {
      writeJson(followUpFile(ctx, targetId, identity.taskId), {
        sourceTaskId: taskId, offerId: id, ...(destination === undefined ? {} : { sourceProjectId: projectId }),
      } satisfies FollowUpLocator)
    }
    const name = destination === undefined ? `Follow up ${task.code ?? task.name} with ${recipient.name}` : `Follow up with ${recipient.name}`
    ctx.projects.createTask({
      projectId: targetId, name, prompt: body.brief, acceptance: body.acceptance, files,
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
