// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Conversation } from '../src/renderer/src/chat/Conversation'

it('removes a source title from the open reply when Knowledge privacy changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = window.perkos
  let notify
  const knowledgeEvidence = vi.fn(async () => ({ first: [{ title: 'Open procedure', kind: 'match', state: 'available' }] }))
  window.perkos = { chats: { knowledgeEvidence }, onEvent: listener => { notify = listener; return () => {} } }
  const node = document.createElement('div')
  const root = createRoot(node)
  try {
    const props = { speaker: { id: 'builder', name: 'Builder', role: 'builder' }, placeholder: 'Type a message', onSend: () => {}, onStop: () => {},
      history: [{ id: 'first', role: 'assistant', content: 'Finished.', at: Date.now() }, { id: 'second', role: 'assistant', content: 'No receipt.', at: Date.now() }],
    }
    await act(async () => root.render(<Conversation {...props} knowledgeChatId="project-a" />))
    expect(knowledgeEvidence).toHaveBeenCalledExactlyOnceWith('project-a', ['first', 'second'])
    const details = [...node.querySelectorAll('details')].find(each => each.firstChild?.textContent === 'Knowledge sources')
    details.open = true
    expect(details.textContent).toContain('Open procedure')
    knowledgeEvidence.mockResolvedValue({ first: [{ kind: 'match', state: 'restricted' }] })
    await act(async () => notify({ type: 'knowledge/privacy' }))
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('Restricted source')
    expect(node.textContent).not.toContain('Open procedure')
    await act(async () => root.render(<Conversation {...props} />))
    expect(node.textContent).not.toContain('Knowledge sources')
  } finally {
    act(() => root.unmount())
    window.perkos = previous
    vi.unstubAllGlobals()
  }
})
