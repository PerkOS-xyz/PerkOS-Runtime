/** The kinds of system notice the person can turn on or off, all on until they choose. */
export const NOTICE_KINDS = [
  { id: 'approvals', label: 'Approvals' },
  { id: 'review', label: 'Work to review' },
  { id: 'questions', label: 'Questions' },
  { id: 'stopped', label: 'Stopped tasks' },
  { id: 'conflicts', label: 'Changes on two computers' },
  { id: 'disk', label: 'Low disk space' },
] as const

export type NoticeKind = (typeof NOTICE_KINDS)[number]['id']
export type NoticePrefs = Record<NoticeKind, boolean>

export const DEFAULT_NOTICE_PREFS: NoticePrefs = { approvals: true, review: true, questions: true, stopped: true, conflicts: true, disk: true }

/** @returns the prefs a stored value says, with every kind not set to false on. */
export function noticePrefs(value: unknown): NoticePrefs {
  const stored = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return Object.fromEntries(NOTICE_KINDS.map(({ id }) => [id, stored[id] !== false])) as NoticePrefs
}
