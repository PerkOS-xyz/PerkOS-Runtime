import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProfileService } from '../src/main/core/profile'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-profile-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function profile(defaultName: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(ProfileService, { dataDir, defaultName })
  return ctx
}

describe('profile', () => {
  it('starts as the computer account, keeps the name the person sets, and refuses an empty one', async () => {
    const ctx = await profile('Alex')
    expect(ctx.profile.get()).toEqual({ name: 'Alex' })
    expect(ctx.profile.update({ name: '  Jamie Davis ' })).toEqual({ name: 'Jamie Davis' })
    expect(() => ctx.profile.update({ name: '   ' })).toThrow('Your name cannot be empty.')
    expect(JSON.parse(readFileSync(join(dataDir, 'profile.json'), 'utf8'))).toEqual({ name: 'Jamie Davis' })
    await ctx.fiber.dispose()

    const again = await profile('Someone else')
    expect(again.profile.get().name).toBe('Jamie Davis')
    await again.fiber.dispose()
  })

  it('is "You" when the account name is unknown', async () => {
    const ctx = await profile('')
    expect(ctx.profile.get().name).toBe('You')
    await ctx.fiber.dispose()
  })
})
