import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { messageTime } from '../src/renderer/src/chat/message-time'
import { Conversation } from '../src/renderer/src/chat/Conversation'
import { NodeChat } from '../src/renderer/src/nodes/NodeChat'

const now = new Date(2026, 10, 11, 12)
afterEach(() => vi.useRealTimers())

it.each(['waiting', 'failed'])('renders the correct queue metadata for a %s message', state => {
  const html = renderToStaticMarkup(createElement(NodeChat, {
    bot: { id: 'codex', name: 'Codex', role: 'builder', runtime: 'codex', model: '', instructions: '' },
    node: {
      id: 'remote', name: 'Laptop', url: 'http://localhost:3170', state: 'online', linkedAt: +now,
      queued: [{ id: 'queued', botId: 'codex', text: 'Hello', at: +now, state, error: 'Agent unavailable' }]
    },
    runtime: undefined
  }))
  expect(html).toContain(`data-state="${state}"`)
  if (state === 'waiting') {
    expect(html).toContain('Waiting to send')
    expect(html).not.toContain('did not take it')
  } else {
    expect(html).not.toContain('Waiting to send')
    expect(html).toContain('Laptop did not take it: Agent unavailable')
  }
})

it('formats today, yesterday, older days and past years using a fixed clock', () => {
  vi.useFakeTimers().setSystemTime(now)
  expect(messageTime(+now)?.label).toBe('Today')
  expect(messageTime(+new Date(2026, 10, 10, 23))?.label).toBe('Yesterday')
  for (const date of [new Date(2026, 10, 2), new Date(2025, 10, 10)]) {
    expect(messageTime(+date)?.label).toBe(new Intl.DateTimeFormat(undefined, {
      weekday: 'short', month: 'short', day: 'numeric',
      ...(date.getFullYear() === 2026 ? {} : { year: 'numeric' })
    }).format(date))
  }
  expect(messageTime(+now)?.time).toBe(new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(now))
  expect(messageTime(+now)?.full).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' }).format(now))
})

it('renders one divider per day, original timestamps and missing timestamps safely', () => {
  vi.useFakeTimers().setSystemTime(now)
  const old = +new Date(2026, 10, 10, 9, 40, 23)
  const history = [
    { role: 'user', content: 'Hello', at: old },
    { role: 'assistant', content: 'Answer', at: old + 120000 },
    { role: 'user', content: 'Today', at: +now },
    { role: 'assistant', content: 'Legacy' }
  ]
  const html = renderToStaticMarkup(createElement(Conversation, {
    speaker: { id: 'codex', name: 'Codex', role: 'coding' },
    history, live: undefined, notice: undefined, placeholder: 'Write', empty: null,
    onSend: () => {}, onStop: () => {}
  }))
  expect(html.match(/class="msg-date"/g)).toHaveLength(2)
  expect(html).toContain('Yesterday')
  expect(html.match(/<time /g)).toHaveLength(3)
  expect(html).toContain(`dateTime="${new Date(old).toISOString()}"`)
  expect(html).toContain('title="')
  expect(html).toContain('Codex')
  expect(html).toContain('Legacy')
  expect(messageTime(undefined)).toBeUndefined()
  expect(messageTime(NaN)).toBeUndefined()
})
