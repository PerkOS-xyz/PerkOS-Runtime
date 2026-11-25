import type { ListenerEvent, ListenerField, ListenerSource } from './contract'

export const LISTENER_FIELDS = {
  'local-webhook': Object.freeze(['event', 'environment'] as const),
  github: Object.freeze(['event', 'action', 'number'] as const),
  email: Object.freeze(['sender', 'verifiedsender', 'subject', 'received'] as const),
} satisfies Record<ListenerSource['kind'], readonly ListenerField[]>

const MAX_FIELD_LENGTH = 256
const MAX_RULE_LENGTH = 2_048
export const LISTENER_RULE_EXAMPLE = 'When event is "invoice.paid" and environment is "production"'
export const LISTENER_GITHUB_RULE_EXAMPLE = 'When event is "pull_request" and action is "opened"'
export const LISTENER_GITHUB_SAMPLE = {
  event: 'pull_request', payload: { action: 'opened', number: 42, pull_request: { number: 42 } },
}
export const LISTENER_MAIL_RULE_EXAMPLE = 'When subject is "Order ready"'
export const LISTENER_MAIL_SAMPLE = {
  sender: 'orders@example.com', subject: 'Order ready', received: '2026-11-24T12:00:00.000Z',
}
export const LISTENER_MAIL_UNAVAILABLE = 'Email requires a configured compatible provider and read-only credentials for the selected inbox.'

const ruleExamples = {
  'local-webhook': LISTENER_RULE_EXAMPLE, github: LISTENER_GITHUB_RULE_EXAMPLE, email: LISTENER_MAIL_RULE_EXAMPLE,
}

export const LISTENER_CLOUD_UNAVAILABLE = 'Cloud webhooks require a compatible PerkOS Cloud ingress and queue service connected through your account.'

export interface ListenerRule {
  source: ListenerSource['kind']
  conditions: ReadonlyArray<{ field: ListenerField; value: string }>
}

function validFieldValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH &&
    !/[\p{Cc}\u2028\u2029]/u.test(value)
}

/** Project the source payload onto its own, bounded scalar fields. */
export function normalizeListenerEvent(source: ListenerSource['kind'], payload: unknown): ListenerEvent {
  const fields: ListenerEvent['fields'] = {}
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const field of LISTENER_FIELDS[source]) {
      const value: unknown = Object.getOwnPropertyDescriptor(payload, field)?.value
      if (validFieldValue(value)) fields[field] = value
    }
  }
  return { source, fields }
}

/** Parse equality conditions joined by "and", with double-quoted JSON strings. */
export function compileListenerRule(source: ListenerSource['kind'], sentence: string): ListenerRule {
  const invalid = () => new Error(
    'Use each supported field at most once with "is" and a double-quoted value. ' +
    'Join conditions with "and". Supported fields: ' + LISTENER_FIELDS[source].join(', ') +
    '. Example: ' + ruleExamples[source],
  )
  if (typeof sentence !== 'string' || sentence.length > MAX_RULE_LENGTH || /[\r\n\u2028\u2029]/u.test(sentence)) {
    throw invalid()
  }
  let rest = sentence.trim().replace(/^when[ \t]+/i, '')
  const conditions: ListenerRule['conditions'][number][] = []
  const allowed: readonly string[] = LISTENER_FIELDS[source]
  while (true) {
    const match = /^([a-zA-Z]+)[ \t]+[iI][sS][ \t]+("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")/.exec(rest)
    if (!match) throw invalid()
    const field = match[1]!.toLowerCase() as ListenerField
    const value: unknown = JSON.parse(match[2]!)
    if (!allowed.includes(field) || !validFieldValue(value) || conditions.some(item => item.field === field)) {
      throw invalid()
    }
    conditions.push({ field, value })
    rest = rest.slice(match[0].length)
    if (!rest) return { source, conditions }
    const and = /^[ \t]+and[ \t]+/i.exec(rest)
    if (!and) throw invalid()
    rest = rest.slice(and[0].length)
  }
}

export function listenerWakeNoteId(runId: string): string {
  return 'listener-wake-' + runId
}

export function matchesListenerRule(rule: ListenerRule, event: ListenerEvent): boolean {
  return event.source === rule.source &&
    rule.conditions.every(({ field, value }) => event.fields[field] === value)
}
