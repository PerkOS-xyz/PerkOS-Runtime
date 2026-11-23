import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { LiveTurns } from '../src/main/core/live'
import type { ApprovalView } from '../src/shared/contract'
import { projectConversationInbox } from '../src/shared/inbox'

it('records the first asking time and clears Inbox rows when approvals withdraw or turns end', async () => {
  const ctx = new Context()
  await ctx.plugin(LiveTurns)
  const clock = vi.spyOn(Date, 'now')
  const base = { botId: 'bot', chatId: 'chat', turnId: 'turn' }
  const start = () => ctx.emit('turn/event', { type: 'turn/start', ...base, source: 'local' })
  const approval = (state: ApprovalView['state']) => ctx.emit('turn/event', {
    type: 'turn/approval', ...base, approval: { id: 'approval', tool: 'bash', reason: 'Run a command', state },
  })
  const inboxTurn = () => ctx.live.list({ includeApprovalTimes: true })[0]
  const rows = () => projectConversationInbox([{ sourceNode: 'local', chatId: base.chatId, turn: inboxTurn() }])

  try {
    start()
    clock.mockReturnValue(10)
    approval('asking')
    clock.mockReturnValue(20)
    approval('asking')
    expect(rows()).toEqual([expect.objectContaining({ since: 10 })])
    expect(ctx.live.list()[0]?.approvals[0]).not.toHaveProperty('askedAt')

    approval('withdrawn')
    expect(inboxTurn()?.approvals[0]).toMatchObject({ state: 'withdrawn', askedAt: 10 })
    expect(rows()).toEqual([])

    start()
    approval('asking')
    expect(rows()).toEqual([expect.objectContaining({ since: 20 })])
    ctx.emit('turn/event', { type: 'turn/done', ...base, message: { role: 'assistant', content: 'Done', at: 30 } })
    expect(rows()).toEqual([])
  } finally {
    clock.mockRestore()
    await ctx.fiber.dispose()
  }
})
