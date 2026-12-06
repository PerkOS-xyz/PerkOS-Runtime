import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import type { Task } from '../../shared/contract'
import { supportKinds, supportLimits, type SupportDraft, type SupportReceipt, type SupportReport, type SupportReporter } from '../../shared/support'
import { looksSecret } from './knowledge/note'

export type ReportRow = {
  id: string
  reporter_name: string
  channel: SupportReport['channel']
  created_at: number
  draft: string
  project_id: string | null
}

type Source = SupportReporter & { channel: SupportReport['channel'] }
export const supportWindow: Source = { id: 'window', name: 'Desktop user', channel: 'app' }
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')
const requestIdPattern = /^[a-zA-Z0-9_-]{8,80}$/
const maxReportsPerDay = 30

function plain(value: unknown, limit: number, label: string, required = false): string | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || value.length > limit) throw new Error(`Enter ${label} using at most ${limit} characters.`)
  const clean = value.trim()
  if (!clean && required) throw new Error(`Enter ${label}.`)
  if (looksSecret(clean) || /(?:ps_[\w-]{43}|bearer\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i.test(clean)) {
    throw new Error('Remove credentials before sending the report.')
  }
  return clean || undefined
}

function cleanDraft(value: unknown): SupportDraft {
  if (value === null || typeof value !== 'object') throw new Error('Enter a report.')
  const { requestId, kind, title, description, expected, impact } = value as Partial<SupportDraft>
  if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) throw new Error('Use a unique request ID (8–80 letters, digits, hyphens or underscores).')
  if (kind === undefined || !supportKinds.includes(kind)) throw new Error('Choose Bug or Improvement.')
  const expectedText = plain(expected, supportLimits.expected, 'the expected result')
  const impactText = plain(impact, supportLimits.impact, 'the impact')
  return {
    requestId, kind,
    title: plain(title, supportLimits.title, 'a title', true)!,
    description: plain(description, supportLimits.description, 'what happened or what would help', true)!,
    ...(expectedText === undefined ? {} : { expected: expectedText }),
    ...(impactText === undefined ? {} : { impact: impactText }),
  }
}

export class Support {
  constructor(private readonly db: DatabaseSync, private readonly task: (id: string, project: string) => Task | undefined) {}

  invite(name: unknown): SupportReporter & { token: string } {
    const reporter = { id: randomUUID(), name: plain(name, 60, 'a reporter name', true)! }
    const token = 'ps_' + randomBytes(32).toString('base64url')
    this.db.prepare('INSERT INTO support_reporters (id, name, token_hash) VALUES (?, ?, ?)').run(reporter.id, reporter.name, tokenHash(token))
    return { ...reporter, token }
  }

  reporters(): SupportReporter[] {
    return this.db.prepare('SELECT id, name FROM support_reporters WHERE revoked_at IS NULL ORDER BY name, id').all() as unknown as SupportReporter[]
  }

  revoke(id: string): void {
    this.db.prepare('UPDATE support_reporters SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id)
  }

  authenticate(authorization: string | undefined, channel: 'web' | 'mcp'): Source | undefined {
    const match = /^Bearer (ps_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')
    if (!match) return undefined
    const reporter = this.db.prepare('SELECT id, name FROM support_reporters WHERE token_hash = ? AND revoked_at IS NULL')
      .get(tokenHash(match[1]!)) as SupportReporter | undefined
    return reporter === undefined ? undefined : { ...reporter, channel }
  }

  submit(value: unknown, source: Source): SupportReceipt {
    const draft = cleanDraft(value)
    const prior = this.db.prepare('SELECT * FROM support_reports WHERE reporter_id = ? AND request_id = ?')
      .get(source.id, draft.requestId) as ReportRow | undefined
    if (prior !== undefined) {
      if (!isDeepStrictEqual(JSON.parse(prior.draft), draft)) throw new Error('That request ID already belongs to another report.')
      return this.receipt(prior)
    }
    const now = Date.now()
    const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM support_reports WHERE reporter_id = ? AND created_at >= ?')
      .get(source.id, now - 86_400_000) as { count: number }
    if (source.channel !== 'app' && count >= maxReportsPerDay) throw new Error('This reporter reached the daily limit. Try again tomorrow.')
    const id = randomUUID()
    this.db.prepare('INSERT INTO support_reports (id, reporter_id, reporter_name, channel, request_id, created_at, draft) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, source.id, source.name, source.channel, draft.requestId, now, JSON.stringify(draft))
    return { id, title: draft.title, kind: draft.kind, createdAt: now, status: 'Received' }
  }

  mine(reporterId: string): SupportReceipt[] {
    const rows = this.db.prepare('SELECT * FROM support_reports WHERE reporter_id = ? ORDER BY created_at DESC, id DESC LIMIT 100')
      .all(reporterId) as ReportRow[]
    return rows.map(row => this.receipt(row))
  }

  inbox(): SupportReport[] {
    const rows = this.db.prepare('SELECT * FROM support_reports ORDER BY created_at DESC, id DESC').all() as ReportRow[]
    return rows.map(row => this.report(row))
  }

  convert(id: string, projectId: string, create: (report: SupportReport) => Task): SupportReport {
    const row = this.db.prepare('SELECT * FROM support_reports WHERE id = ?').get(id) as ReportRow | undefined
    if (!row) throw new Error('This report no longer exists.')
    if (row.project_id !== null && row.project_id !== projectId) throw new Error('This report is already tied to another project.')
    const report = this.report(row)
    if (report.task !== undefined) return report
    // Persist the destination before creating the task. Its stable ID makes a retry safe after a lost response.
    this.db.prepare('UPDATE support_reports SET project_id = ? WHERE id = ?').run(projectId, id)
    const task = create(report)
    return { ...report, projectId, task: this.taskLink(task), status: task.status === 'Done' ? 'Resolved' : 'Accepted' }
  }

  private taskLink(task: Task): NonNullable<SupportReport['task']> {
    return { id: task.id, ...(task.code === undefined ? {} : { code: task.code }) }
  }

  private linkedTask(row: ReportRow): Task | undefined {
    return row.project_id === null ? undefined : this.task(row.id, row.project_id)
  }

  private receipt(row: ReportRow, task = this.linkedTask(row)): SupportReceipt {
    const { kind, title } = JSON.parse(row.draft) as SupportDraft
    return { id: row.id, kind, title, createdAt: row.created_at, status: task === undefined ? 'Received' : task.status === 'Done' ? 'Resolved' : 'Accepted' }
  }

  private report(row: ReportRow): SupportReport {
    const { description, expected, impact } = JSON.parse(row.draft) as SupportDraft
    const task = this.linkedTask(row)
    return {
      ...this.receipt(row, task), description, reporter: row.reporter_name, channel: row.channel,
      ...(expected === undefined ? {} : { expected }),
      ...(impact === undefined ? {} : { impact }),
      ...(row.project_id === null ? {} : { projectId: row.project_id }),
      ...(task === undefined ? {} : { task: this.taskLink(task) }),
    }
  }
}
