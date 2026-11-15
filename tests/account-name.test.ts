import { describe, expect, it } from 'vitest'
import { proposedName } from '../src/main/core/account-name'

describe('the name the app proposes for the person', () => {
  it('is the first word of the account\'s full name', () => {
    expect(proposedName('Ana Maria Lopez', 'ana')).toBe('Ana')
    expect(proposedName('  ana maria\n', 'amlopez')).toBe('Ana')
    expect(proposedName('Ana\tLopez', 'x')).toBe('Ana')
  })

  it('leaves out the mark after the first word, and cuts by whole characters', () => {
    expect(proposedName('Lopez, Ana', 'x')).toBe('Lopez')
    expect(proposedName('Dr. Ana Lopez', 'x')).toBe('Dr')
    const faces = String.fromCodePoint(0x1f600).repeat(70)
    expect([...proposedName(faces, 'x')]).toHaveLength(60)
    expect(proposedName(faces, 'x').endsWith(String.fromCodePoint(0x1f600))).toBe(true)
  })

  it('is the account\'s short name where the system gives no full name', () => {
    expect(proposedName('', 'ana')).toBe('Ana')
    expect(proposedName('   \n', 'osx')).toBe('Osx')
  })

  it('is empty when the account is hidden, so the profile starts as "You"', () => {
    expect(proposedName('', '')).toBe('')
  })

  it('holds nothing a person cannot see, and no more than a name may', () => {
    expect(proposedName(`A${String.fromCharCode(0x200b)}na Lopez`, 'x')).toBe('Ana')
    expect(proposedName('a'.repeat(80), 'x')).toHaveLength(60)
  })
})
