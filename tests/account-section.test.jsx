// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountSection } from '../src/renderer/src/settings/AccountSection'

let root, container, account, listeners
/** What the sign-in service lists as the computers of the account; a test changes it, or makes it fail. */
let computers
/** What the computer says when asked; a test changes it as the sign-in moves on. */
let status

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  root = createRoot(container)
  listeners = []
  status = { canSignIn: true, signingIn: false }
  computers = []
  account = {
    computers: vi.fn(() => (computers instanceof Error ? Promise.reject(computers) : Promise.resolve(computers))),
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

const SIGNED_IN = { wallet: '0x52908400098527886e0f7030069857d2e4169ee7', chain: 'evm', signedInAt: Date.UTC(2026, 10, 13) }
const rows = () => [...container.querySelectorAll('.account-computers li')]

it('lists the computers of the account and says which one is this', async () => {
  const now = Date.now()
  status = { canSignIn: true, signingIn: false, account: SIGNED_IN }
  computers = [
    { id: 'device-2', name: 'PerkOS', firstSeenAt: Date.UTC(2026, 10, 13, 15), lastSeenAt: now - 30_000, current: true },
    { id: 'device-1', name: 'Mac mini in the studio', firstSeenAt: Date.UTC(2026, 10, 2, 15), lastSeenAt: now - 3 * 3_600_000, current: false },
    { id: 'device-3', name: 'Old laptop', firstSeenAt: Date.UTC(2026, 9, 1, 15), current: false },
  ]
  await render()
  expect(container.textContent).toContain('Computers in this account')
  expect(rows().map(row => row.querySelector('strong').textContent)).toEqual(['PerkOS', 'Mac mini in the studio', 'Old laptop'])
  // This computer is told apart in words, not only by its border.
  expect(rows().map(row => row.querySelector('.option-tag')?.textContent)).toEqual(['This computer', undefined, undefined])
  expect(rows()[0].dataset.current).toBe('true')
  expect(rows()[0].querySelector('.option-where').textContent).toMatch(/^First signed in .*2026 · seen just now$/)
  expect(rows()[1].querySelector('.option-where').textContent).toMatch(/· seen 3 hours ago$/)
  // One that was never seen again says only when it came.
  expect(rows()[2].querySelector('.option-where').textContent).toMatch(/^First signed in .*2026$/)
  // This computer is in the list: nothing to add.
  expect(container.textContent).not.toContain('Sign out and sign in again')
})

it('says how to add this computer when its session came before computers were listed', async () => {
  status = { canSignIn: true, signingIn: false, account: SIGNED_IN }
  await render()
  expect(rows()).toHaveLength(0)
  expect(container.textContent).toContain('No computer is listed yet. Sign out and sign in again here to add it')

  computers = [{ id: 'device-1', name: 'Mac mini', firstSeenAt: Date.UTC(2026, 10, 2), current: false }]
  // A new sign-in reads the list again.
  status = { ...status, account: { ...SIGNED_IN, signedInAt: SIGNED_IN.signedInAt + 1000 } }
  await tell({ type: 'account', account: status.account })
  expect(account.computers).toHaveBeenCalledTimes(2)
  expect(rows()).toHaveLength(1)
  expect(container.textContent).toContain('This computer is not in the list. Sign out and sign in again here to add it')
})

it('says why when the list cannot be read, and leaves the account as it is', async () => {
  status = { canSignIn: true, signingIn: false, account: SIGNED_IN }
  computers = new Error('Cannot reach PerkOS to read the computers of this account. Check the connection and try again.')
  await render()
  expect(container.querySelector('.account-computers').textContent).toContain('Cannot reach PerkOS to read the computers of this account.')
  expect(rows()).toHaveLength(0)
  expect(container.textContent).toContain('0x5290…9ee7')
  expect(button('Sign out')).toBeDefined()
})

it('asks for no list while nobody is signed in', async () => {
  await render()
  expect(account.computers).not.toHaveBeenCalled()
  expect(container.querySelector('.account-computers')).toBeNull()
})

