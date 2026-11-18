import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Runtimes } from '../src/main/core/runtimes'
import type { RuntimeStatus } from '../src/shared/contract'

it('refreshes only the requested runtime and keeps the other last statuses', async () => {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  const status = (id: string): RuntimeStatus => ({ id, label: id, where: '', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [] })
  const local = vi.fn(async () => status('ollama'))
  const subscription = vi.fn(async () => status('subscription'))
  try {
    ctx.runtimes.add({ id: 'ollama', status: local, async *chat() {} })
    ctx.runtimes.add({ id: 'subscription', status: subscription, async *chat() {} })
    await ctx.runtimes.refresh()
    local.mockClear()
    subscription.mockClear()
    const previous = ctx.runtimes.known().find(item => item.id === 'subscription')
    await ctx.runtimes.refresh('ollama')
    expect(local).toHaveBeenCalledOnce()
    expect(subscription).not.toHaveBeenCalled()
    expect(ctx.runtimes.known().find(item => item.id === 'subscription')).toBe(previous)
    await ctx.runtimes.refresh(undefined, true)
    expect(subscription).toHaveBeenCalledWith(true)
  } finally { await ctx.fiber.dispose() }
})
