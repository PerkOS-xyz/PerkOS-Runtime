import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type ApiHost, createApi } from '../src/main/api'
import { ProfileService } from '../src/main/core/profile'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-profile-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function profile(defaultName: string | (() => string)): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(ProfileService, { dataDir, defaultName })
  return ctx
}

describe('profile', () => {
  it('asks the computer account for a name only when none is kept', async () => {
    let asked = 0
    const account = (): string => { asked++; return 'Alex' }
    const first = await profile(account)
    expect(first.profile.get().name).toBe('Alex')
    expect(asked).toBe(1)
    first.profile.update({ name: 'Jamie' })
    await first.fiber.dispose()
    const again = await profile(account)
    expect(again.profile.get().name).toBe('Jamie')
    expect(asked).toBe(1)
    await again.fiber.dispose()
  })

  it('starts as the computer account, keeps the name the person sets, and refuses an empty one', async () => {
    const ctx = await profile('Alex')
    expect(ctx.profile.get()).toEqual({ name: 'Alex', introduced: false })
    expect(ctx.profile.update({ name: '  Jamie Davis ' })).toEqual({ name: 'Jamie Davis', introduced: false })
    expect(() => ctx.profile.update({ name: '   ' })).toThrow('Your name cannot be empty.')
    expect(JSON.parse(readFileSync(join(dataDir, 'profile.json'), 'utf8'))).toEqual({ name: 'Jamie Davis', introduced: false })
    await ctx.fiber.dispose()

    const again = await profile('Someone else')
    expect(again.profile.get().name).toBe('Jamie Davis')
    await again.fiber.dispose()
  })

  const stored = (): unknown => JSON.parse(readFileSync(join(dataDir, 'profile.json'), 'utf8'))

  it('asks a new computer once what to call the person and the computer, and remembers it was asked', async () => {
    // A folder nothing has run in: not asked yet, and that is written down at once, before anything else lands in it.
    const first = await profile('Alex')
    expect(first.profile.get().introduced).toBe(false)
    expect(stored()).toEqual({ introduced: false })
    await first.fiber.dispose()
    // The app was closed before the question was answered, and by now the folder holds the computer's identity:
    // it is still a new computer, and is asked.
    writeFileSync(join(dataDir, 'node.json'), '{"id":"n1"}')
    const second = await profile('Alex')
    expect(second.profile.get().introduced).toBe(false)
    expect(second.profile.update({ name: 'Jamie', introduced: true })).toEqual({ name: 'Jamie', introduced: true })
    // Asked happens once: nothing sets it back.
    expect(second.profile.update({ introduced: false })).toEqual({ name: 'Jamie', introduced: true })
    await second.fiber.dispose()
    const third = await profile('Alex')
    expect(third.profile.get()).toEqual({ name: 'Jamie', introduced: true })
    await third.fiber.dispose()
  })

  it('lets only the person at the computer answer that they were asked', async () => {
    const ctx = await profile('Alex')
    const away: ApiHost = { local: false, pickFolder: async () => { throw new Error('no picker') }, openExternal: async () => undefined }
    const update = (host: ApiHost, patch: unknown): unknown => createApi(ctx, host).handlers['profile.update']!(patch)
    // A paired phone and a linked computer may still change the name; they cannot answer the question for the person.
    for (const host of [away, { ...away, peer: 'another-node' }]) {
      expect(() => update(host, { introduced: true })).toThrow('name must be text.')
      expect(update(host, { name: 'Jamie', introduced: true })).toEqual({ name: 'Jamie', introduced: false })
    }
    expect(update({ ...away, local: true }, { introduced: true })).toEqual({ name: 'Jamie', introduced: true })
    await ctx.fiber.dispose()
  })

  it('counts a computer already in use as asked: its names are changed in Settings', async () => {
    for (const [file, before] of [['node.json', undefined], ['bots.json', undefined], ['node.json', '{"name":"Jamie Davis"}']] as const) {
      rmSync(dataDir, { recursive: true, force: true }); dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-profile-'))
      writeFileSync(join(dataDir, file), '{}')
      if (before !== undefined) writeFileSync(join(dataDir, 'profile.json'), before)
      const ctx = await profile('Alex')
      expect(ctx.profile.get(), file).toEqual({ name: before === undefined ? 'Alex' : 'Jamie Davis', introduced: true })
      // The name the person had is kept as it was written.
      expect(stored()).toEqual(before === undefined ? { introduced: true } : { name: 'Jamie Davis', introduced: true })
      await ctx.fiber.dispose()
    }
  })

  it('is "You" when the account name is unknown', async () => {
    const ctx = await profile('')
    expect(ctx.profile.get().name).toBe('You')
    await ctx.fiber.dispose()
  })
})
