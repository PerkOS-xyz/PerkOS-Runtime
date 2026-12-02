import { appendFile, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { knowledgeSanitizer } from '../src/main/core/knowledge-sanitize'

describe('turn-local knowledge sanitization', () => {
  it('defaults to off and opts in for each known online route', () => {
    for (const route of ['own-vendor', 'paid-api', 'free'] as const) {
      expect(knowledgeSanitizer(route)).toBeUndefined()
      const turn = knowledgeSanitizer(route, true)
      expect(turn?.mask('ana@example.test')).toBe('[EMAIL_1]')
    }
    expect(knowledgeSanitizer('local', true)).toBeUndefined()
    expect(knowledgeSanitizer(undefined, true)?.mask('Email contact@example.test.')).toBe('Email [EMAIL_1].')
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
    const turn = knowledgeSanitizer('own-vendor', true)!
    const first = turn.mask('ada@example.test is the contact. [EMAIL_1] is a literal example.')
    expect(first).toBe('[EMAIL_1] is the contact. [TEXT_1] is a literal example.')
    expect(turn.mask('sam@example.test is in the trimmed section.')).toContain('[EMAIL_2]')
    expect(turn.retain(first + '\n' + first)).toBe(1)
    expect(turn.restore('[EMAIL_1], [EMAIL_2], [TEXT_1]')).toBe('ada@example.test, [EMAIL_2], [EMAIL_1]')
    turn.clear()
    expect(turn.restore('[EMAIL_1]')).toBe('[EMAIL_1]')
    const next = knowledgeSanitizer('own-vendor', true)!
    expect(next.mask('sam@example.test')).toBe('[EMAIL_1]')
    expect(next.restore('[EMAIL_1]')).toBe('sam@example.test')
  })

  it('reports newly written occurrences of dispatched placeholders without changing files', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'perkos-placeholder-'))
    try {
      const turn = knowledgeSanitizer('own-vendor', true)!
      expect(await turn.watchFiles(folder)).toBeUndefined()
      const email = 'ada@example.test'
      const token = turn.mask(email)
      const trimmed = turn.mask('sam@example.test')
      const sample = join(folder, 'sample.txt')
      await writeFile(sample, `Existing example ${token}`)
      const check = (await turn.watchFiles(folder))!
      turn.retain(token)

      await writeFile(sample, `An edited example ${token}`)
      await writeFile(join(folder, 'unrelated.txt'), trimmed)
      expect(await check()).toBeUndefined()

      await writeFile(sample, `An edited example ${token}\nAnother occurrence ${token}`)
      const draft = join(folder, 'draft.txt')
      const contents = 'a'.repeat(64 * 1024 - 3) + token
      await writeFile(draft, contents)
      const notice = await check()
      expect(notice?.found).toBe(true)
      expect(notice?.text).toContain('wrote knowledge placeholders into "draft.txt", "sample.txt"')
      expect(notice?.text).not.toContain(email)
      expect(await readFile(draft, 'utf8')).toBe(contents)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('skips workspace metadata and directory links, and warns for changed files beyond the scan limit', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'perkos-placeholder-limits-'))
    try {
      const folder = join(parent, 'workspace')
      const outside = join(parent, 'outside')
      await mkdir(folder)
      await mkdir(outside)
      await symlink(outside, join(folder, 'linked'), 'junction')
      const metadata = ['.git', '.perkos', 'node_modules']
      for (const name of metadata) await mkdir(join(folder, name))
      const large = join(folder, 'large.bin')
      const dropped = await open(large, 'w')
      try { await dropped.truncate(4 * 1024 * 1024 + 1) } finally { await dropped.close() }
      const turn = knowledgeSanitizer('own-vendor', true)!
      const value = 'ada@example.test'
      const token = turn.mask(value)
      const check = (await turn.watchFiles(folder))!
      for (const name of metadata) await writeFile(join(folder, name, 'sample.txt'), token)
      await writeFile(join(outside, 'sample.txt'), token)
      expect(await check()).toBeUndefined()

      await appendFile(large, token)
      expect(await check()).toMatchObject({ found: false, text: expect.stringContaining('could not check every changed workspace file') })
      await writeFile(join(folder, value + '.txt'), token)
      const notice = await check()
      expect(notice?.found).toBe(true)
      expect(notice?.text).toContain('a file with a hidden name')
      expect(notice?.text).not.toContain(value)
      expect(await readFile(join(outside, 'sample.txt'), 'utf8')).toBe(token)
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })
})
