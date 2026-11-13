// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountSection } from '../src/renderer/src/settings/AccountSection'

let root, container, account, listeners
/** What the computer says when asked; a test changes it as the sign-in moves on. */
let status

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  root = createRoot(container)
  listeners = []
  status = { canSignIn: true, signingIn: false }
  account = {
    status: vi.fn(() => Promise.resolve({ ...status })),
    signIn: vi.fn(),
    cancelSignIn: vi.fn(() => { status = { ...status, signingIn: false }; return Promise.resolve() }),
    signOut: vi.fn().mockResolvedValue(undefined),
  }
  window.perkos = { account, onEvent: listener => { listeners.push(listener); return () => { listeners = listeners.filter(each => each !== listener) } } }
})
afterEach(() => act(() => root.unmount()))

const render = () => act(async () => root.render(<AccountSection />))
const button = text => [...container.querySelectorAll('button')].find(each => each.textContent === text)
const click = text => act(async () => button(text).click())
const tell = event => act(async () => { for (const listener of listeners) listener(event) })

it('lets the person cancel a sign-in that was already waiting when the view opened', async () => {
  // The view was closed and opened again while the browser was still open: this view did not start the sign-in.
  status = { canSignIn: true, signingIn: true }
  await render()
  expect(container.textContent).toContain('Finish signing in in your browser.')

  await click('Cancel')
  expect(account.cancelSignIn).toHaveBeenCalledTimes(1)
  // It answers: the waiting line is gone and signing in is offered again.
  expect(container.textContent).not.toContain('Finish signing in in your browser.')
  expect(button('Sign in to PerkOS')).toBeDefined()
  expect(button('Cancel')).toBeUndefined()
})

it('stops waiting when the computer says the sign-in ended, with no click', async () => {
  status = { canSignIn: true, signingIn: true }
  await render()
  expect(button('Cancel')).toBeDefined()
  // It ended somewhere else: it ran out of time, or another window cancelled it.
  status = { canSignIn: true, signingIn: false }
  await tell({ type: 'account/waiting', signingIn: false })
  expect(button('Cancel')).toBeUndefined()
  expect(button('Sign in to PerkOS')).toBeDefined()
})

it('shows a sign-in that another window started', async () => {
  await render()
  expect(button('Sign in to PerkOS')).toBeDefined()
  status = { canSignIn: true, signingIn: true }
  await tell({ type: 'account/waiting', signingIn: true })
  expect(container.textContent).toContain('Finish signing in in your browser.')
})

it('does not call a cancel the person asked for an error, and still shows a real one', async () => {
  let fail
  account.signIn = vi.fn(() => { status = { ...status, signingIn: true }; return new Promise((_, reject) => { fail = reject }) })
  await render()
  await click('Sign in to PerkOS')
  expect(button('Cancel')).toBeDefined()
  await click('Cancel')
  await act(async () => fail(new Error('The sign-in was cancelled.')))
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(button('Sign in to PerkOS')).toBeDefined()

  // One that ended by itself is said plainly.
  await click('Sign in to PerkOS')
  status = { ...status, signingIn: false }
  await act(async () => fail(new Error('The sign-in was not finished in the browser in time. Choose Sign in to PerkOS again.')))
  expect(container.querySelector('[role="alert"]').textContent).toContain('not finished in the browser in time')
})

it('shows who signed in when the computer says someone did', async () => {
  await render()
  status = { canSignIn: true, signingIn: false, account: { wallet: '0x52908400098527886e0f7030069857d2e4169ee7', chain: 'evm', signedInAt: Date.UTC(2026, 10, 12) } }
  await tell({ type: 'account', account: status.account })
  expect(container.textContent).toContain('0x5290…9ee7')
  expect(button('Sign out')).toBeDefined()
})
