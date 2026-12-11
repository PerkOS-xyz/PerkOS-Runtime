/** The desktop receives only the identifiers needed to follow a Kernel execution. */
export interface KernelRunView {
  runId: string
  attemptId?: string
  state?: 'queued' | 'running' | 'waiting' | 'cancelling' | 'reconciling' | 'interrupted' | 'succeeded' | 'failed' | 'cancelled'
  problem?: 'access' | 'cursor' | 'connection'
}

export interface KernelAdmissionView {
  taskId: string
  taskRevision: number
  state: 'pending' | 'committed' | 'rejected'
  runId?: string
}

export interface KernelExecutionView {
  available: boolean
  runs: KernelRunView[]
  admissions: KernelAdmissionView[]
}
