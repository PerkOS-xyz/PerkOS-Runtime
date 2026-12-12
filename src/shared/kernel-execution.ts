import type { WalletChain } from './contract'

export interface KernelProjectTarget {
  scope: { organizationId: string; projectId: string }
  authority: { authorityId: string; authorityEpoch: number }
}

export interface KernelCloudTransferPreview {
  account: { chain: WalletChain; wallet: string }
  projectName: string
  metadata: KernelProjectTarget & {
    intent: 'transfer-project'
    source: { organizationId: string; projectId: string }
  }
  key: string
  revision: string
  receipt?: KernelCloudTransferReceipt
  reservation?: KernelCloudReservationStatus
  approvalPending?: true
  taskSelection?: KernelCloudTransferTaskSelection
  archiveAvailable?: true
  archiveApprovalAvailable?: true
  archiveLoaded?: true
  stagingApprovalAvailable?: true
  staging?: KernelCloudStagingState
  materializationAvailable?: true
  materializationApprovalAvailable?: true
  materializationNeedsArchive?: true
  materialization?: KernelCloudMaterializationState
  activationAvailable?: true
  activationApprovalAvailable?: true
  activation?: KernelCloudActivationState
}

export type KernelCloudActivationState = { state: 'request-started' | 'needs-recovery' } | { state: 'activated'; receiptId: string }

export type KernelCloudMaterializationState = { state: 'request-started' | 'needs-recovery' } | { state: 'materialized'; receiptId: string }
export type KernelCloudStagingState = { state: 'request-started' | 'needs-recovery' } | { state: 'staged'; receiptId: string }
export interface KernelCloudStagingApproval { state: 'opened' | 'verified'; expiresAt: number }

export interface KernelCloudTransferTaskSelection {
  taskId: string
  taskRevision: number
  revision: string
  selected?: true
}

export interface KernelCloudTransferTaskConfirmation {
  projectName: string
  receipt: KernelCloudReservationReceipt
  taskId: string
  taskRevision: number
}

export interface KernelCloudTransferReceipt {
  intentKey: string
  state: 'recorded-locally'
  recordedAt: string
}

export interface KernelCloudReservationConfirmation {
  account: KernelCloudTransferPreview['account']
  projectName: string
  intent: { intentKey: string; source: KernelProjectTarget; destination: KernelProjectTarget }
  sourceOrigin: string
  destinationOrigin: string
}

export interface KernelCloudReservationReceipt {
  state: 'pending-import'
  intentKey: string
  receiptId: string
  sourceReceiptId: string
  recordedAt: string
}

export type KernelCloudReservationStatus = KernelCloudReservationReceipt | { state: 'request-started' | 'needs-recovery' }

/** The desktop receives only the identifiers needed to follow a Kernel execution. */
export interface KernelRunView {
  runId: string
  taskId?: string
  attemptId?: string
  state?: 'queued' | 'running' | 'waiting' | 'cancelling' | 'reconciling' | 'interrupted' | 'succeeded' | 'failed' | 'cancelled'
  problem?: 'access' | 'cursor' | 'connection'
}

export function kernelRunCanRetry(run: KernelRunView | undefined): boolean {
  return run?.problem === undefined && (run?.state === 'failed' || run?.state === 'interrupted')
}

export interface KernelRetryDetails {
  taskId: string
  taskRevision: number
}

export interface KernelAdmissionView {
  taskId: string
  taskRevision: number
  state: 'pending' | 'committed' | 'rejected'
  retryOfRunId?: string
  runId?: string
  receiptId?: string
}

export interface KernelCloudBoardView {
  revision?: string
  state: 'ready' | 'pending' | 'committed' | 'rejected' | 'unavailable'
  receiptId?: string
  run?: KernelRunView
}

export interface KernelCloudReviewSelection {
  generation: number
  revision: number
}

export interface KernelCloudReviewPlan extends KernelCloudReviewSelection {
  text: string
  previousRevision?: number
}

export interface KernelExecutionView {
  available: boolean
  cloudTransferPreview?: true
  cloudTransferReservation?: true
  runs: KernelRunView[]
  admissions: KernelAdmissionView[]
}
