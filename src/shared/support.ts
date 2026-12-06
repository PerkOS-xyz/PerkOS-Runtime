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

const string = (maxLength: number) => ({ type: 'string', maxLength })
export const supportGuide = {
  title: 'Report a bug or suggest an improvement',
  sections: [
    { title: 'In Runtime', text: 'Open your user menu, choose Support, and select Bug or Improvement under New report.' },
    { title: 'With an invitation', text: 'Open the support link provided by the team, enter your access key, and fill in the same form.' },
    { title: 'From an agent', text: 'Use support_report in the MCP connection you already use with Runtime. For an invited connection, use the support endpoint and your access key.' },
    { title: 'What to include', text: 'Give it a short title. Describe what happened or what would help. For a bug, include the steps and expected result. Add the impact if you know it. Keep passwords and private keys out of the report.' },
    { title: 'Follow up', text: 'Keep the report reference. Check My reports or call support_my_reports. The team reviews submissions and can turn them into tasks. The receipt shows Received, Accepted, or Resolved.' },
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
    description: 'List the most recent reports submitted with this support credential and their status.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
]
