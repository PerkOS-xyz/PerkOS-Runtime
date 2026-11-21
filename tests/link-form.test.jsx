// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { NodesView } from '../src/renderer/src/nodes/NodesView'

let root
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
async function mount(link, account) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = {
    account,
    nodes: { self: vi.fn().mockResolvedValue({ id: 'laptop', name: 'Laptop', version: 'a44330c' }), link, finishLink: vi.fn().mockResolvedValue({ id: 'studio' }), cancelLink: vi.fn().mockResolvedValue(true) },
    onEvent: () => () => {},
  }
  const container = document.createElement('div')
  // A form submits only when it is in the page.
  document.body.append(container)
  root = createRoot(container)
  await showNodes([])
  return container
}
async function showNodes(nodes) {
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} onChat={() => {}} />))
}
async function type(element, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = container => container.querySelector('.computer-link-form button[type="submit"]')

async function enterCode(container, address = 'studio.local:3170') {
  await type(container.querySelector('#link-address'), address)
  await type(container.querySelector('#link-code'), '123 456')
}

it('joins by address and six-digit code, then waits for the inviting computer', async () => {
  vi.useFakeTimers()
  const link = vi.fn().mockResolvedValue({ id: 'request', check: '064821', name: 'Studio Mac', fingerprint: 'ABCD-1234-5678-9ABC' })
  const container = await mount(link)
  expect(container.querySelector('.computer-link-text').textContent).toContain(
    'Signed in to the same account on both? Your other computers appear here to join, and you still confirm each one.')
  expect(button(container).disabled).toBe(true)
  await type(container.querySelector('#link-address'), 'studio.local:3170')
  expect(button(container).disabled).toBe(true)
  await type(container.querySelector('#link-code'), '123')
  expect(button(container).disabled).toBe(true)
  await enterCode(container)
  await act(async () => button(container).click())
  expect(link).toHaveBeenLastCalledWith('studio.local:3170', '123456')
  expect(container.querySelector('.link-waiting [role="status"]').textContent).toContain('Waiting for approval on Studio Mac. Give it this number: 064 821')
  expect(container.textContent).toContain('Inviting computer’s fingerprint ABCD-1234-5678-9ABC')
  expect(button(container).disabled).toBe(true)
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(window.perkos.nodes.finishLink).toHaveBeenCalledWith('request')
  expect(container.textContent).toContain('Linked to Studio Mac.')
})

it('passes a pasted invitation to the key exchange with its fingerprint intact', async () => {
  const link = vi.fn().mockResolvedValue({ id: 'request', check: '123456', name: 'Studio', fingerprint: 'ABCD-1234-5678-9ABC' })
  const container = await mount(link)
  const invitation = 'perkos-link://invite?address=http%3A%2F%2Fstudio.local%3A3170&code=123456&fingerprint=ABCD-1234-5678-9ABC'
  await type(container.querySelector('#link-invitation'), ' ' + invitation + ' ')
  await act(async () => button(container).click())
  expect(link).toHaveBeenCalledWith(invitation, '')
  expect(container.querySelector('.link-waiting')).not.toBeNull()
})

it('joins the selected account computer by address without an invitation code', async () => {
  const link = vi.fn().mockResolvedValue({ id: 'request', check: '123456', name: 'Studio' })
  const container = await mount(link, {
    status: async () => ({ account: {} }),
    computers: async () => [{ id: 'here', name: 'Laptop', current: true }, { id: 'there', name: 'Studio', current: false }],
  })
  const select = container.querySelector('#link-account')
  expect([...select.options].map(option => option.textContent)).toEqual(['Use an invitation', 'Studio'])
  await act(async () => {
    select.value = 'there'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await type(container.querySelector('#link-address'), 'studio.local:3170')
  await act(async () => button(container).click())
  expect(link).toHaveBeenCalledWith('studio.local:3170', '', 'there')
})

it('shows why the other computer did not link', async () => {
  const container = await mount(vi.fn().mockRejectedValue(new Error('That computer is signed in to another PerkOS account. Link it with a code.')))
  await enterCode(container)
  await act(async () => button(container).click())
  expect(container.querySelector('[role="alert"]').textContent).toBe('That computer is signed in to another PerkOS account. Link it with a code.')
  // What was typed stays, to try again with a code.
  expect(container.querySelector('#link-address').value).toBe('studio.local:3170')
})

it('announces success when the roster updates before the approval poll resolves', async () => {
  vi.useFakeTimers()
  const container = await mount(vi.fn().mockResolvedValue({ id: 'request', check: '123456', name: 'Studio' }))
  const linked = { id: 'studio', name: 'Studio', state: 'offline', queued: [], url: 'http://studio.local:3170', linkedAt: Date.now() }
  let finish
  window.perkos.nodes.finishLink.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  await enterCode(container, 'studio.local')
  await act(async () => button(container).click())
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  await showNodes([linked])
  expect(container.querySelector('.link-waiting')).not.toBeNull()
  await act(async () => finish(linked))
  expect(container.textContent).toContain('Linked to Studio.')
  expect(container.querySelector('.link-waiting')).toBeNull()
})

it.each(['denied', 'expired'])('shows when a waiting request is %s', async outcome => {
  vi.useFakeTimers()
  const container = await mount(vi.fn().mockResolvedValue({ id: 'request', check: '123456', name: 'Studio' }))
  const message = outcome === 'denied' ? 'That link request was denied.' : 'That link request expired.'
  window.perkos.nodes.finishLink.mockRejectedValue(new Error(message))
  await enterCode(container, 'studio.local')
  await act(async () => button(container).click())
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(container.querySelector('[role="alert"]').textContent).toBe(message)
  expect(container.querySelector('.link-waiting')).toBeNull()
})

it('cancels a waiting request and stops polling', async () => {
  vi.useFakeTimers()
  const container = await mount(vi.fn().mockResolvedValue({ id: 'request', check: '123456', name: 'Studio' }))
  await enterCode(container, 'studio.local')
  await act(async () => button(container).click())
  await act(async () => container.querySelector('.link-waiting button').click())
  expect(window.perkos.nodes.cancelLink).toHaveBeenCalledWith('request')
  expect(container.querySelector('.link-waiting')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(3000))
  expect(window.perkos.nodes.finishLink).not.toHaveBeenCalled()
})
