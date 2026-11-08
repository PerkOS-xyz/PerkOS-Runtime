import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoreEvent } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { isBusy, retryable } from '../src/main/core/engine'
import { Orgs } from '../src/main/core/orgs'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { tokens, Usage } from '../src/main/core/usage'

let dataDir: string
let ctx: Context

/** Answers with a fixed text and reports 600 prompt and 400 output tokens. */
const counted: BotRuntime = {
  id: 'counted',
  status: async () => ({ id: 'counted', label: 'Counted', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m1'], defaultModel: 'm1', actions: [] }),
  async *chat() {
    yield { type: 'text', delta: 'Done.' }
    yield { type: 'usage', prompt: 600, output: 400, route: 'counted-route' }
  },
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-usage-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Usage, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  ctx.runtimes.add(counted)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

async function turn(botId: string): Promise<CoreEvent[]> {
  const events: CoreEvent[] = []
  const off = ctx.on('turn/event', event => {
    events.push(event)
  })
  try {
    ctx.chats.send(botId, 'Go')
  } catch (error) {
    off()
    throw error
  }
  for (let i = 0; i < 200 && !events.some(event => event.type === 'turn/done' || event.type === 'turn/error'); i++) await new Promise(resolve => setTimeout(resolve, 5))
  off()
  return events
}

describe('usage', () => {
  it('counts each turn and stops an agent at its daily limit, after a warning at 80%', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'counted', model: '', instructions: '', dailyTokens: 2500 })
    expect(bot.dailyTokens).toBe(2500)

    await turn(bot.id)
    expect(ctx.usage.today(bot.id)).toBe(1000)
    const second = await turn(bot.id)
    expect(second.some(event => event.type === 'turn/status' && event.text.includes('80%'))).toBe(false)
    expect(ctx.usage.today(bot.id)).toBe(2000)

    const third = await turn(bot.id)
    expect(third.some(event => event.type === 'turn/status' && event.text.includes('80%'))).toBe(true)
    const fourth = await turn(bot.id)
    const stop = fourth.find(event => event.type === 'turn/error')
    expect(stop?.type === 'turn/error' ? stop.error : '').toContain('used its 2.5K tokens for today')
    expect(ctx.usage.today(bot.id)).toBe(3000)

    const updated = ctx.bots.update(bot.id, { dailyTokens: 0 })
    expect(updated.dailyTokens).toBeUndefined()
    expect((await turn(bot.id)).some(event => event.type === 'turn/done')).toBe(true)
  })

  it('reports today, the week by agent and by model, and resting providers', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'counted', model: '', instructions: '' })
    await turn(bot.id)
    const report = ctx.usage.report(ctx.bots.list(), [{ label: 'Groq', until: Date.now() + 30_000, reason: 'busy (rate limited)' }])
    expect(report.today).toEqual([{ botId: bot.id, tokens: 1000, turns: 1 }])
    expect(report.week.days).toHaveLength(7)
    expect(report.week.days.at(-1)?.tokens).toBe(1000)
    expect(report.week.agents[0]).toMatchObject({ label: 'Scout', prompt: 600, output: 400, turns: 1 })
    expect(report.week.models[0]?.label).toBe('counted-route · m1')
    expect(report.cooling[0]?.label).toBe('Groq')
  })

  it('writes token counts short', () => {
    expect(tokens(950)).toBe('950')
    expect(tokens(12_400)).toBe('12.4K')
    expect(tokens(250_000)).toBe('250K')
    expect(tokens(1_200_000)).toBe('1.2M')
  })
})

describe('provider failover', () => {
  it('moves on from a busy or unreachable provider, and not from a refused key', () => {
    expect(isBusy({ message: '429 Too Many Requests' })).toBe(true)
    expect(isBusy({ message: 'x', code: 'RATE_LIMIT' })).toBe(true)
    expect(retryable({ message: '503 Service Unavailable' })).toBe(true)
    expect(retryable({ message: 'fetch failed' })).toBe(true)
    expect(retryable({ message: '401: invalid token', code: 'AUTH' })).toBe(false)
  })
})
