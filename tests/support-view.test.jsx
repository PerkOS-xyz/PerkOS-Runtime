// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ExternalSupport, SupportView } from '../src/renderer/src/support/SupportView'
import { DocumentationView } from '../src/renderer/src/documentation/DocumentationView'

let host, root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const submit = form => act(async () => {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
})
const click = name => act(async () => {
  const button = [...host.querySelectorAll('button')].find(button => button.textContent === name)
  expect(button).toBeDefined()
  button.click()
})

it('uses the external form to submit and retries a network failure with the same request ID', async () => {
  const sent = []
  vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
    expect(options.headers.authorization).toBe('Bearer support-test-key')
    if (!options.body) return { ok: true, json: async () => [] }
    const draft = JSON.parse(options.body)
    sent.push(draft)
    if (sent.length === 1) throw new TypeError('Network unavailable')
    return { ok: true, json: async () => ({ ...draft, id: 'support-reference', status: 'Received', createdAt: Date.now() }) }
  }))
  await act(async () => root.render(<ExternalSupport />))
  host.querySelector('[name=key]').value = 'support-test-key'
  await submit(host.querySelector('form'))
  const form = host.querySelector('form')
  form.querySelector('[name=title]').value = 'Blank dialog'
  form.querySelector('[name=description]').value = 'The task dialog opens blank.'
  await submit(form)
  expect(host.textContent).toContain('Retry sending')
  await click('Retry sending')
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual(sent[0])
  expect(sent[0]).not.toHaveProperty('expected')
  expect(sent[0]).not.toHaveProperty('impact')
  expect(host.textContent).toContain('Report received. Reference support-reference')
  expect(host.textContent).toContain('My reports')
})

it('reports with the signed-in account and clears receipts when its identity changes', async () => {
  let receive
  let title = 'First reporter'
  const account = { chain: 'evm', wallet: 'first', signedInAt: 1 }
  const mine = vi.fn(async () => [{ id: title, kind: 'bug', title: title + ' report', status: 'Received', createdAt: 1 }])
  const onSignIn = vi.fn()
  const send = vi.fn(async draft => ({ id: 'test', ...draft, status: 'Received', createdAt: 1 }))
  await act(async () => root.render(<SupportView api={{ mine, submit: send }} onSignIn={onSignIn} onOpenGuide={vi.fn()}
    accountApi={{ status: async () => ({}) }} onEvent={fn => { receive = fn; return () => undefined }} />))
  await click('Sign in to PerkOS')
  expect(onSignIn).toHaveBeenCalledOnce()
  expect(mine).not.toHaveBeenCalled()

  await act(async () => receive({ type: 'account', account }))
  expect(host.textContent).toContain('First reporter report')
  expect(host.querySelector('[name=key]')).toBeNull()
  const form = host.querySelector('form')
  form.querySelector('[name=title]').value = 'Blank dialog'
  form.querySelector('[name=description]').value = 'The task dialog opens blank.'
  await submit(form)
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ title: 'Blank dialog' }))

  title = 'Second reporter'
  await act(async () => receive({ type: 'account', account: { ...account, wallet: 'second' } }))
  expect(host.textContent).toContain('Second reporter report')
  expect(host.textContent).not.toContain('First reporter report')
  await act(async () => receive({ type: 'account' }))
  expect(host.textContent).not.toContain('Second reporter report')
})

it('explains self-service reporting in Documentation and sends paired browsers to the desktop', async () => {
  const open = vi.fn()
  await act(async () => root.render(<DocumentationView initialTopic="support" onOpenSupport={open} />))
  expect(host.querySelector('article h2')?.textContent).toBe('Support')
  expect(host.textContent).toContain('support_report')
  expect(host.textContent).toContain('support_my_reports')
  await click('Open Support')
  expect(open).toHaveBeenCalledOnce()
  await act(async () => root.render(<SupportView api={{ mine: async () => [] }} onOpenGuide={open} onSignIn={vi.fn()} onEvent={() => () => undefined} />))
  expect(host.textContent).toContain('Open Support in the Runtime desktop app')
  expect(host.textContent).not.toContain('Team inbox')
  await click('How to report')
  expect(open).toHaveBeenCalledTimes(2)
})


it('opens the whole Runtime manual and searches across its topics', async () => {
  await act(async () => root.render(<DocumentationView onOpenSupport={vi.fn()} />))
  expect(host.querySelector('article h2')?.textContent).toBe('Getting started')
  expect([...host.querySelectorAll('nav button')].map(button => button.textContent)).toEqual([
    'Getting started', 'Projects and boards', 'Agents and models', 'Sparky and decisions',
    'Review and releases', 'Computers and devices', 'Knowledge and privacy', 'Routines and listeners',
    'MCP and external agents', 'Settings and activity', 'Updates and recovery', 'System and deployment', 'Support',
  ])
  expect(host.querySelectorAll('article ol li')).toHaveLength(5)
  const input = host.querySelector('input[type=search]')
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  const search = text => act(async () => {
    set.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await search('replacement link')
  expect(host.querySelector('article h2')?.textContent).toBe('Review and releases')
  expect(host.querySelector('article').textContent).toContain('previous build attempt')
  await search('headless backup')
  expect(host.querySelector('article h2')?.textContent).toBe('System and deployment')
  await search('not a documentation topic')
  expect(host.querySelector('[role=status]')?.textContent).toContain('No documentation topics')
  await search('')
  await click('MCP and external agents')
  expect(host.querySelector('article h2')?.textContent).toBe('MCP and external agents')
  expect(host.querySelector('article').textContent).toContain('support_help')
})
