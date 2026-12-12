import type { ReviewCaptureRef, ReviewCheckReceipt, ReviewCheckRef, ReviewDiffRef } from './review-criterion-evidence'
import type { ReviewFileRef } from './folder-delivery'

/** A desktop person's offer between two seats in the same Desk and task attempt. */
export type DeskHandoffState = 'pending' | 'accepted' | 'refused' | 'cancelled' | 'expired'
export type DeskHandoffDecision = Exclude<DeskHandoffState, 'pending' | 'expired'>

export interface DeskHandoffSeat {
  id: string
  name: string
  agentId: string
  agentName: string
  role: string
}

export interface DeskHandoffDraft {
  requestId: string
  runId: string
  fromSeat: string
  toSeat: string
  brief: string
  acceptance: string
  tokenBudget?: number
  outputFile?: string
  reviewCheck?: ReviewCheckRef
}

export interface DeskHandoff extends Omit<DeskHandoffDraft, 'fromSeat' | 'toSeat'> {
  projectId: string
  taskId: string
  attemptId: string
  ownerCounter?: number
  permissionDigest: string
  runNumber: number
  from: DeskHandoffSeat
  to: DeskHandoffSeat
  state: DeskHandoffState
  createdAt: number
  expiresAt: number
  decidedAt?: number
  decidedBy?: 'person'
  followUpRevokedAt?: number
  recipientSession?: string
  recipientReceipt?: DeskHandoffRecipientReceipt
}

export type DeskHandoffResponse = 'acknowledged' | 'declined'

export type DeskHandoffCheckSummary = { state: 'available'; attempt: number; criterionLine: number; receipt: ReviewCheckReceipt }
  | { state: 'unavailable' }

export type DeskHandoffAssignment = Pick<DeskHandoff, 'projectId' | 'taskId' | 'runId' | 'requestId' | 'brief' | 'acceptance' | 'expiresAt' | 'tokenBudget' | 'outputFile'> & {
  kind: 'desk-handoff'; followUpTaskId: string; reviewCheck?: DeskHandoffCheckSummary
}

export type DeskHandoffRecipientReceipt = Pick<DeskHandoffAssignment, 'projectId' | 'taskId' | 'runId' | 'requestId' | 'followUpTaskId'> & {
  agentId: string; decision: DeskHandoffResponse; at: number
}

type DeskHandoffFollowUp = { state: 'ready' | 'unavailable' }
  | { state: 'created'; taskId: string; taskCode?: string; recipientStatus?: 'waiting' | 'unavailable'; canAskRecipient?: true }

export const LINKED_DESK_HANDOFF_PREFLIGHT = 'tasks.linkedDeskHandoffPreflight'
export const LINKED_DESK_HANDOFF_OFFER = 'tasks.linkedDeskHandoffOffer'
export const LINKED_DESK_HANDOFF_RESULT = 'tasks.linkedDeskHandoffResult'

export interface LinkedDeskHandoffDestination extends DeskHandoffSeat {
  nodeId: string
  nodeName: string
}

export interface LinkedDeskHandoffClaim {
  taskId: string
  runId: string
  attemptId: string
  ownerCounter?: number
  seatId: string
  agentId: string
  policy: string
}

export interface LinkedDeskHandoffPreview {
  destination: LinkedDeskHandoffDestination
  runId: string
  key: string
  offerId: string
  supportsOutputFile?: true
  supportsReviewCheck?: true
  supportsReviewFile?: true
  supportsReviewDiff?: true
  supportsReviewCapture?: true
}

export type LinkedDeskOfferDraft = Pick<DeskHandoffDraft, 'brief' | 'acceptance' | 'tokenBudget' | 'outputFile' | 'reviewCheck'> & {
  reviewFile?: ReviewFileRef
  reviewDiff?: ReviewDiffRef
  reviewCapture?: ReviewCaptureRef
}
export interface LinkedDeskOfferReceipt {
  id: string
  receivedAt: number
  expiresAt: number
}
type LinkedDeskOfferEvidence = { reviewCheckComputer?: string; reviewFile?: ReviewFileRef; reviewDiff?: ReviewDiffRef; reviewCapture?: ReviewCaptureRef }

export interface LinkedDeskFollowUpTarget {
  projectId: string
  seatId: string
  key: string
}

export interface LinkedDeskFollowUpDestination extends LinkedDeskFollowUpTarget {
  name: string
  seatName: string
}

export interface LinkedDeskOffer extends Omit<LinkedDeskOfferDraft, 'reviewCheck' | 'reviewFile' | 'reviewDiff' | 'reviewCapture'>, LinkedDeskOfferReceipt, LinkedDeskOfferEvidence {
  seatId: string
  followUpDestinations?: LinkedDeskFollowUpDestination[]
}

export type LinkedDeskOfferDecision = 'accepted' | 'declined'
export interface LinkedDeskOfferDecisionReceipt {
  id: string
  runId: string
  seatId: string
  decision: LinkedDeskOfferDecision
  decidedAt: number
  followUp?: { taskId: string; taskCode?: string; projectId?: string; projectName?: string }
}

export type LinkedDeskOfferResult = { id: string; status: 'pending' | 'unavailable' }
  | { id: string; status: 'decided'; receipt: Omit<LinkedDeskOfferDecisionReceipt, 'followUp'> }

export interface DeskHandoffView {
  attempt?: { runId: string; runNumber: number }
  senders: DeskHandoffSeat[]
  recipients: DeskHandoffSeat[]
  linkedRecipients?: LinkedDeskHandoffDestination[]
  linkedOffers?: LinkedDeskOffer[]
  linkedDecisions?: Array<LinkedDeskOfferDecisionReceipt & LinkedDeskOfferEvidence & {
    preparation?: { expiresAt: number; destinations: LinkedDeskFollowUpDestination[] }
  }>
  sentLinkedDecisions?: (Omit<LinkedDeskOfferDecisionReceipt, 'followUp'> & { authorityExpiresAt?: number })[]
  watchLinkedDecisions?: true
  handoffs: Array<DeskHandoff & { followUp?: DeskHandoffFollowUp }>
}

export const DESK_HANDOFF_LIMITS = { brief: 2000, acceptance: 1000, tokenBudget: 2_000_000, outputFile: 240 } as const
