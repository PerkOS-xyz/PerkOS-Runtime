import { describe, expect, it } from 'vitest'
import { looksPersonal, looksSecret, personalDataMatches } from '../src/shared/knowledge-scan'

const seed12 = [...Array(11).fill('abandon'), 'about']
const seed24 = [...Array(23).fill('abandon'), 'art']
const rawKey = 'ab019e3d'.repeat(8)

describe('secret scanning', () => {
  it.each([
    ['an API key', ['sk', 'abcdefghijklmnopqrstuv12345678'].join('-')],
    ['an API key', ['sk', 'ant', 'abcdefghijklmnopqrstuv12345678'].join('-')],
    ['a GitHub token', ['ghp', 'a'.repeat(36)].join('_')],
    ['a GitHub token', ['github', 'pat', 'a'.repeat(40)].join('_')],
    ['an AWS access key', 'AKIA' + 'A'.repeat(16)],
    ['a Slack token', ['xoxb', '1'.repeat(20)].join('-')],
    ['a Google API key', 'AIza' + 'a'.repeat(35)],
    ['a JSON web token', ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.')],
    ['a seed phrase', ['Seed phrase:', seed12.join(' ')].join('\n')],
    ['a seed phrase', ['Wallet backup', seed12.join(' '), 'Store offline'].join('\n')],
    ['a seed phrase', [...Array(14).fill('abandon'), 'address'].join(' ')],
    ['a seed phrase', [...Array(17).fill('abandon'), 'agent'].join(' ')],
    ['a seed phrase', [...Array(20).fill('abandon'), 'admit'].join(' ')],
    ['a seed phrase', ['Wallet backup', seed24.slice(0, 12).join(' '), seed24.slice(12).join(' ')].join('\r\n')],
    ['a raw private key', rawKey],
    ['a raw private key', '0x' + rawKey],
    ['a PEM private key', ['-----BEGIN ', 'OPENSSH PRIVATE KEY', '-----\nkey data'].join('')],
    ['a Stripe secret key', ['sk', 'live', 'example0123456789'].join('_')],
    ['a Stripe restricted key', ['rk', 'live', 'example0123456789'].join('_')],
    ['a secret in a .env assignment', ['DATABASE_PASSWORD', 't8a4po=='].join('=')],
    ['a secret in a .env assignment', ['export SERVICE_TOKEN ', ' "sample value" # env'].join('=')],
    ['a password in a URL', ['https:', '//user:p%40ss@example.test/path'].join('')],
  ])('finds %s', (reason, text) => {
    expect(looksSecret(text)).toBe(reason)
  })

  it.each([
    'We chose skeleton loaders and asked for a new password.',
    'const password = getPassword()\nif (password === input) submit()',
    ['password', 'process.env.PASSWORD'].join(' = '),
    'PASSWORD=sample',
    ['export API_TOKEN', '"$' + '{SHARED_TOKEN}"'].join('='),
    'TOKEN_LIMIT=1000\nPUBLIC_KEY_PATH=~/.ssh/id_rsa.pub',
    'https://user@example.test:8443',
    'https://example.test/path?email=user@example.test',
    'The first word is abandon, and the manual lists all the remaining words.',
    'Please write this short story about each happy child near that village.',
    Array(12).fill('abandon').join(' '),
    [...seed12, 'ability'].join(' '),
    'sha256: ' + rawKey,
    rawKey + '0',
    '3aZ2'.repeat(22) + 'a',
  ])('accepts harmless text %#', text => {
    expect(looksSecret(text)).toBeUndefined()
  })
})

describe('personal data scanning', () => {
  it.each([
    ['email address', 'Contact alex+notes@example.test.'],
    ['phone number', 'Call +1 (202) 555-0123.'],
    ['phone number', 'Call +44 20 7946 0958.'],
    ['street address', 'Meet at 123 N. Example Avenue, Apt 4.'],
    ['street address', 'Address: 123 example road.'],
    ['wallet address', 'EVM: 0x' + 'ab12'.repeat(10)],
    ['wallet address', 'Bitcoin: 1' + 'abcd2'.repeat(6)],
    ['government ID', 'SSN: 123-45-6789'],
    ['government ID', 'Passport number: X12345678'],
    ['person name', 'Full Name: Imani Jones.'],
    ['amount', 'Paid EUR 2,500.50.'],
  ])('finds a %s', (kind, text) => {
    expect(looksPersonal(text)).toEqual([kind])
  })

  it('returns distinct kinds and leaves ordinary text alone', () => {
    expect(looksPersonal('alex@example.test and sam@example.test can call 202-555-0123.'))
      .toEqual(['email address', 'phone number'])
    expect(looksPersonal('There is 1 easy way to do it. Meet on North Avenue in 12 minutes on 2026-11-30.')).toEqual([])
  })

  it('finds each occurrence and selects only the value', () => {
    const text = 'Passport number: X12345678. Email: a@example.test or a@example.test.'
    expect(personalDataMatches(text).map(({ kind, start, end }) => [kind, text.slice(start, end)])).toEqual([
      ['email address', 'a@example.test'],
      ['email address', 'a@example.test'],
      ['government ID', 'X12345678'],
    ])
  })
})
