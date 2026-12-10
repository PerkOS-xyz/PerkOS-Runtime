export const accountSupportCalls = new Set(['support.submitWithSession', 'support.mineWithSession'])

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

export interface SupportSubmitter {
  submit(draft: SupportDraft): Promise<SupportReceipt>
  mine(): Promise<SupportReceipt[]>
}

const string = (maxLength: number) => ({ type: 'string', maxLength })
export const supportGuide = {
  title: 'Report a bug or suggest an improvement',
  sections: [
    { title: 'In Runtime', text: 'Sign in to PerkOS in Runtime. Open your user menu, choose Support, and select Bug or Improvement under New report.' },
    { title: 'With an invitation', text: 'Open the support link provided by the team, enter your access key, and fill in the same form.' },
    { title: 'From an agent', text: 'Sign in to PerkOS in Runtime, then pair the local coordinator with the Coordinate permission in Settings → Devices. Call support_report and support_my_reports. If it was paired before session reporting was available, pair it again after signing in.' },
    { title: 'What to include', text: 'Give it a short title. Describe what happened or what would help. For a bug, include the steps and expected result. Add the impact if you know it. Keep passwords and private keys out of the report.' },
    { title: 'Follow up', text: 'Keep the report reference. Check My reports or call support_my_reports. Only your own receipts appear here. The support team reviews reports in Admin and can approve a separate task summary.' },
  ],
  mcpExample: {
    requestId: 'support-example-001', kind: 'bug', title: 'Blank task dialog',
    description: 'Open a board and select a task. The dialog is blank.',
    expected: 'The dialog shows the task details.',
  },
  mcpRetry: 'Reuse the same requestId and content when retrying a report.',
}

export const supportTools: Array<{
  name: string
  description: string
  inputSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: false }
}> = [
  {
    name: 'support_help',
    description: 'Learn how to report a Runtime bug or improvement and track the report. Includes an example.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'support_report',
    description: 'Report a Runtime bug or improvement. Use a stable requestId when retrying the same report. Share only information intended for the support team.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['requestId', 'kind', 'title', 'description'],
      properties: {
        requestId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{8,80}$' },
        kind: { type: 'string', enum: supportKinds },
        title: string(supportLimits.title), description: string(supportLimits.description),
        expected: string(supportLimits.expected), impact: string(supportLimits.impact),
      },
    },
  },
  {
    name: 'support_my_reports',
    description: 'List the most recent reports for your PerkOS account and their status.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
]

export const supportWorkerTools: typeof supportTools = [
  {
    name: 'support_pending_tasks',
    description: 'List approved task summaries for the organization assigned to this support worker key.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
]
export const SUPPORT_TRIAGE_DESK_ID = 'support-triage'
export const SUPPORT_TRIAGE_ACCEPTANCE = 'Hand in a short diagnosis, proposed priority and next action. Cite the approved summary, flag unknowns, and leave any customer response for a person to review.'
export const SUPPORT_DELIVERY_LIMIT = 2_000
export const SUPPORT_DELIVERY_HISTORY = 5

export interface SupportDelivery {
  revision: number
  summary: string
}
