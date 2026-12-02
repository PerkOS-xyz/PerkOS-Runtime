import { describe, expect, it } from 'vitest'
import { knowledgeSanitizer } from '../src/main/core/knowledge-sanitize'

describe('turn-local knowledge sanitization', () => {
  it('defaults to off and leaves local routes alone', () => {
    expect(knowledgeSanitizer('own-vendor')).toBeUndefined()
    expect(knowledgeSanitizer('free')).toBeUndefined()
    expect(knowledgeSanitizer('local', true)).toBeUndefined()
    expect(knowledgeSanitizer('own-vendor', true)).toBeDefined()
    expect(knowledgeSanitizer('paid-api', true)).toBeDefined()
    expect(knowledgeSanitizer('free', true)).toBeDefined()
  })

  it('masks and restores the scanner’s supported values without serializing the map', () => {
    const turn = knowledgeSanitizer('own-vendor', true)!
    const wallet = '0x' + 'ab12'.repeat(10)
    const note = 'Name: Ana García. Write to ana@example.test or call 202-555-0123.\n'
      + 'Address: 123 Example Avenue. Passport number: X12345678.\n'
      + 'Invoice: $1,250.00. Wallet: ' + wallet + '.'
    const masked = turn.mask(note)
    expect(masked).toBe('Name: [PERSON_1]. Write to [EMAIL_1] or call [PHONE_1].\n'
      + 'Address: [ADDRESS_1]. Passport number: [ID_1].\n'
      + 'Invoice: [AMOUNT_1]. Wallet: [WALLET_1].')
    expect(turn.mask('Follow up with ana@example.test.')).toBe('Follow up with [EMAIL_1].')
    expect(turn.restore(masked)).toBe(note)
    expect(turn.restore('[EMAIL_99]')).toBe('[EMAIL_99]')
    expect(JSON.stringify(turn)).toBe('{}')
    expect(Object.keys(turn)).toEqual([])
  })

  it('restores only dispatched values and clears them at the end of the turn', () => {
    const turn = knowledgeSanitizer('free', true)!
    const first = turn.mask('ada@example.test is the contact. [EMAIL_1] is a literal example.')
    expect(first).toBe('[EMAIL_1] is the contact. [TEXT_1] is a literal example.')
    expect(turn.mask('sam@example.test is in the trimmed section.')).toContain('[EMAIL_2]')
    turn.retain(first)
    expect(turn.restore('[EMAIL_1], [EMAIL_2], [TEXT_1]')).toBe('ada@example.test, [EMAIL_2], [EMAIL_1]')
    turn.clear()
    expect(turn.restore('[EMAIL_1]')).toBe('[EMAIL_1]')
    const next = knowledgeSanitizer('free', true)!
    expect(next.mask('sam@example.test')).toBe('[EMAIL_1]')
    expect(next.restore('[EMAIL_1]')).toBe('sam@example.test')
  })
})
