export const supportKinds = ['bug', 'improvement'] as const
export type SupportKind = typeof supportKinds[number]
export const supportKindLabels: Record<SupportKind, string> = { bug: 'Bug', improvement: 'Improvement' }
export const supportLimits = { title: 120, description: 4000, expected: 1000, impact: 500 } as const

export interface SupportDraft {
  requestId: string
  kind: SupportKind
  title: string
  description: string
  expected?: string
  impact?: string
}

export interface SupportReceipt {
  id: string
  kind: SupportKind
  title: string
  createdAt: number
  status: 'Received' | 'Accepted' | 'Resolved'
}

export interface SupportReport extends SupportReceipt {
  description: string
  expected?: string
  impact?: string
  reporter: string
  channel: 'app' | 'web' | 'mcp'
  projectId?: string
  task?: { id: string; code?: string }
}

export interface SupportReporter {
  id: string
  name: string
}

export interface SupportAccess {
  reporters: SupportReporter[]
  url?: string
}

export interface SupportSubmitter {
  submit(draft: SupportDraft): Promise<SupportReceipt>
  mine(): Promise<SupportReceipt[]>
}
