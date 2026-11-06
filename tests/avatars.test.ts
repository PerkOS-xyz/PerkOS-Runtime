import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { AVATAR_ARCHETYPES, defaultAvatar, isAgentAvatar, MAX_AVATAR_PHOTO_LENGTH, SPARKY_AVATAR } from '../src/shared/avatars'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-avatars-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function bots(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  return ctx
}

const PHOTO = `data:image/jpeg;base64,/9j/${'A'.repeat(400)}==`
const draft = { role: 'researcher', runtime: 'free', model: '', instructions: '' }

describe('agent avatars', () => {
  it('ships one image per archetype, named as PerkOS App names them', () => {
    const files = readdirSync(fileURLToPath(new URL('../src/renderer/src/avatars/v3', import.meta.url))).sort()
    expect(files).toEqual(AVATAR_ARCHETYPES.map(item => `${String(item.id).padStart(2, '0')}-${item.slug}.webp`))
  })

  it('gives Sparky its own face and a new agent its role\'s face', async () => {
    const ctx = await bots()
    expect(ctx.bots.list()[0]).toMatchObject({ name: 'Sparky', avatar: SPARKY_AVATAR })
    expect(ctx.bots.create({ ...draft, name: 'Scout' }).avatar).toBe(2)
    expect(ctx.bots.create({ ...draft, name: 'Penny', avatar: 15 }).avatar).toBe(15)
    expect(ctx.bots.create({ ...draft, name: 'Pic', avatar: PHOTO }).avatar).toBe(PHOTO)
    await ctx.fiber.dispose()
  })

  it('never keeps a remote image, an unknown id or an oversized photo', async () => {
    const ctx = await bots()
    for (const avatar of ['https://example.com/face.png', 99, `data:image/jpeg;base64,/9j/${'A'.repeat(MAX_AVATAR_PHOTO_LENGTH)}`]) {
      expect(isAgentAvatar(avatar)).toBe(false)
      expect(ctx.bots.create({ ...draft, name: 'Scout', avatar }).avatar).toBe(2)
    }
    await ctx.fiber.dispose()
  })

  it('keeps the face when the role changes later', async () => {
    const ctx = await bots()
    const scout = ctx.bots.create({ ...draft, name: 'Scout' })
    expect(ctx.bots.update(scout.id, { role: 'sales' }).avatar).toBe(2)
    await ctx.fiber.dispose()
  })

  it('gives agents saved before avatars a face once, refreshes Sparky\'s unedited instructions, and stores both', async () => {
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', role: 'assistant', runtime: 'ollama', model: '', instructions: 'You are Sparky, the PerkOS helper. You run on a local model on this computer, with no account and no key. Help the person set up their bots and connect the agents they already use. Keep answers short: numbered steps, plain words.', createdAt: 1 },
      { id: 'b', name: 'Copy', role: 'Copywriter', runtime: 'ollama', model: '', instructions: '', createdAt: 2 },
    ]))
    const ctx = await bots()
    const [sparky, copy] = ctx.bots.list()
    expect(sparky?.avatar).toBe(SPARKY_AVATAR)
    expect(sparky?.instructions).not.toContain('local model')
    expect(JSON.parse(readFileSync(join(dataDir, 'bots.json'), 'utf8'))[0].instructions).toBe(sparky?.instructions)
    expect(AVATAR_ARCHETYPES.find(item => item.id === copy?.avatar)?.roles).toContain('builder')
    expect(JSON.parse(readFileSync(join(dataDir, 'bots.json'), 'utf8'))[1].avatar).toBe(copy?.avatar)
    expect(defaultAvatar('Copywriter', 'Copy')).toBe(copy?.avatar)
    await ctx.fiber.dispose()
  })
})
