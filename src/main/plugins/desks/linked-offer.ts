import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LinkPermission } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, LINKED_DESK_HANDOFF_OFFER } from '../../../shared/desk-handoff'
import type { DeskHandoffView, LinkedDeskHandoffClaim, LinkedDeskOffer, LinkedDeskOfferDecision, LinkedDeskOfferDecisionReceipt, LinkedDeskOfferDraft, LinkedDeskOfferReceipt } from '../../../shared/desk-handoff'
import { hasUnseen } from '../../../shared/unseen'
import { field } from '../../core/json'
import { readJson, writeJson } from '../../core/store'
import { linkCall, linkGrants } from '../../link-permission'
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
  return { brief: read('brief'), acceptance: read('acceptance'), ...(typeof tokenBudget === 'number' ? { tokenBudget } : {}) }
}

export function linkedOfferId(projectId: string, owner: string, receiver: string, claim: LinkedDeskHandoffClaim): string {
  return sha(['linked-desk-offer-v1', projectId, owner, receiver, claim.taskId, claim.runId, claim.attemptId, claim.ownerCounter, claim.seatId, claim.agentId])
}

type HeldOffer = LinkedDeskOfferReceipt & {
  digest: string
  body?: LinkedDeskOfferDraft & { nodeId: string; claim: LinkedDeskHandoffClaim }
  decisionReceipt?: LinkedDeskOfferDecisionReceipt
}
const offerFile = (ctx: Context, projectId: string, taskId: string) => join(ctx.db.dataDir, 'desk-linked-offers', sha([projectId, taskId]) + '.json')

export function readLinkedOffers(ctx: Context, projectId: string, taskId: string): HeldOffer[] {
  const held = readJson(offerFile(ctx, projectId, taskId), []) as HeldOffer[]
  if (!Array.isArray(held) || held.length > MAX_OFFERS) throw new Error('The held Desk proposals could not be read.')
  return held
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

export function linkedOffersView(ctx: Context, projectId: string, taskId: string): Pick<DeskHandoffView, 'linkedOffers' | 'linkedDecisions'> {
  const file = offerFile(ctx, projectId, taskId)
  const held = readLinkedOffers(ctx, projectId, taskId)
  const pending: LinkedDeskOffer[] = []
  const decisions: LinkedDeskOfferDecisionReceipt[] = []
  const remaining = held.map(record => {
    const { body, decisionReceipt, id, receivedAt, expiresAt } = record
    if (decisionReceipt) decisions.push(decisionReceipt)
    if (!body) return record
    const allowed = currentBody(ctx, projectId, taskId, record)
    if (!allowed) return { ...record, body: undefined }
    const { nodeId: _node, claim, ...draft } = allowed
    pending.push({ id, receivedAt, expiresAt, ...draft, seatId: claim.seatId })
    return record
  })
  if (remaining.some((record, index) => record !== held[index])) writeJson(file, remaining)
  return { ...(pending.length ? { linkedOffers: pending } : {}), ...(decisions.length ? { linkedDecisions: decisions } : {}) }
}

export function decideLinkedOffer(ctx: Context, projectId: string, taskId: string, id: string,
  decision: LinkedDeskOfferDecision): LinkedDeskOfferDecisionReceipt {
  if (!/^[a-f0-9]{64}$/.test(id) || ctx.projects.task(taskId, projectId)?.projectId !== projectId) {
    throw new Error('Choose a linked Desk proposal on this task.')
  }
  const held = readLinkedOffers(ctx, projectId, taskId)
  const offer = held.find(record => record.id === id)
  if (offer?.decisionReceipt) {
    if (offer.decisionReceipt.decision !== decision) throw new Error('This linked Desk proposal already has a decision.')
    return offer.decisionReceipt
  }
  const body = offer && currentBody(ctx, projectId, taskId, offer)
  const save = (record: HeldOffer) => writeJson(offerFile(ctx, projectId, taskId), held.map(each => each === offer ? record : each))
  if (!offer || !body) {
    if (offer?.body) save({ ...offer, body: undefined })
    throw new Error('This linked Desk proposal expired or its authority changed.')
  }
  const receipt = { id, runId: body.claim.runId, seatId: body.claim.seatId, decision, decidedAt: Date.now() }
  save({ ...offer, body: undefined, decisionReceipt: receipt })
  return receipt
}

export function holdLinkedOffer(ctx: Context, projectId: string, peer: string, input: unknown, proof: unknown, draft: unknown,
  grant: LinkPermission): LinkedDeskOfferReceipt {
  const { key, claim, nodeId } = verifyLinkedHandoff(ctx, projectId, peer, input)
  const until = field(proof, 'until')
  const mac = field(proof, 'mac')
  const now = Date.now()
  if (typeof until !== 'number' || !Number.isSafeInteger(until) || until <= now || until > now + PROOF_MS
    || typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(proofMac(key, until, grant), Buffer.from(mac, 'hex'))) {
    throw new Error('Verify the connected Desk seat again before sending.')
  }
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
