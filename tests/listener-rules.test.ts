import { expect, it } from 'vitest'
import { compileListenerRule, LISTENER_RULE_EXAMPLE, matchesListenerRule, normalizeListenerEvent } from '../src/shared/listeners'

const source = 'local-webhook'
const sample = normalizeListenerEvent(source, { event: 'invoice.paid', environment: 'production', raw: 'private' })

it.each([
  [LISTENER_RULE_EXAMPLE, true],
  ['EVENT IS "invoice.paid"', true],
  ['environment is "production" AND event is "invoic\\u0065.paid"', true],
  ['event is "Invoice.paid"', false],
  ['event is "invoice.paid" and environment is "staging"', false],
  ['event is "invoice.paid and environment is production"', false],
])('matches %s against the same projection', (sentence, expected) => {
  expect(matchesListenerRule(compileListenerRule(source, sentence), sample)).toBe(expected)
})

it.each([
  '',
  'always',
  'event is invoice.paid',
  'event is "invoice.paid" or environment is "production"',
  'event contains "invoice"',
  'raw is "private"',
  'event is "one" and event is "two"',
  'event is "invoice.paid" and',
  'event is "invoice.paid";',
  'event is "\\U0061"',
  'event is "line\\nbreak"',
])('rejects unsupported sentences with a working example (%s)', sentence => {
  expect(() => compileListenerRule(source, sentence)).toThrow(LISTENER_RULE_EXAMPLE)
})

it('bounds values and ignores inherited, structured, and unknown properties', () => {
  expect(sample.fields).toEqual({ event: 'invoice.paid', environment: 'production' })
  expect(normalizeListenerEvent(source, { event: { nested: 'invoice.paid' }, environment: 'x'.repeat(257) }).fields).toEqual({})
  expect(normalizeListenerEvent(source, Object.create({ event: 'invoice.paid' })).fields).toEqual({})
  expect(normalizeListenerEvent(source, { event: 'one\ntwo' }).fields).toEqual({})
  expect(() => compileListenerRule(source, 'event is "' + 'x'.repeat(257) + '"')).toThrow(LISTENER_RULE_EXAMPLE)
  expect(matchesListenerRule(compileListenerRule(source, 'event is "invoice.paid"'), normalizeListenerEvent(source, {}))).toBe(false)
})
