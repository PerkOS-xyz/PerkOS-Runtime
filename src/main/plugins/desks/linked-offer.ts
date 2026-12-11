import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LinkPermission } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, LINKED_DESK_HANDOFF_OFFER, type LinkedDeskHandoffClaim, type LinkedDeskOffer, type LinkedDeskOfferDraft, type LinkedDeskOfferReceipt } from '../../../shared/desk-handoff'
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

type HeldOffer = LinkedDeskOfferReceipt & { digest: string; body?: LinkedDeskOfferDraft & { nodeId: string; claim: LinkedDeskHandoffClaim } }
const offerFile = (ctx: Context, projectId: string, taskId: string) => join(ctx.db.dataDir, 'desk-linked-offers', sha([projectId, taskId]) + '.json')

export function readLinkedOffers(ctx: Context, projectId: string, taskId: string): HeldOffer[] {
  const held = readJson(offerFile(ctx, projectId, taskId), []) as HeldOffer[]
  if (!Array.isArray(held) || held.length > MAX_OFFERS) throw new Error('The held Desk proposals could not be read.')
  return held
}

export function visibleLinkedOffers(ctx: Context, projectId: string, taskId: string): LinkedDeskOffer[] {
  const held = readLinkedOffers(ctx, projectId, taskId)
  const visible: LinkedDeskOffer[] = []
  const remaining = held.map(record => {
    const { body, digest: _digest, ...receipt } = record
    if (!body) return record
    const { nodeId, claim, ...draft } = body
    const grant = linkGrants.get(ctx.root)?.(nodeId)
    if (Date.now() < record.expiresAt && grant && linkCall(ctx, grant, LINKED_DESK_HANDOFF_OFFER, [projectId, claim]).allowed) {
      try {
        verifyLinkedHandoff(ctx, projectId, nodeId, claim)
        visible.push({ ...receipt, ...draft, seatId: claim.seatId })
        return record
      } catch { /* A proposal whose authority changed retains only its receipt. */ }
    }
    return { ...receipt, digest: record.digest }
  })
  if (remaining.some((record, index) => record !== held[index])) writeJson(offerFile(ctx, projectId, taskId), remaining)
  return visible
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
