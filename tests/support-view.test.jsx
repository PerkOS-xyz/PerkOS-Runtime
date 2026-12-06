// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ExternalSupport, SupportView } from '../src/renderer/src/support/SupportView'
import { DocumentationView } from '../src/renderer/src/documentation/DocumentationView'

let host, root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.sessionStorage.clear()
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
  expect(host.textContent).toContain('Report received. Reference support-reference')
  expect(host.textContent).toContain('My reports')
})

it('shows MCP reports in the team inbox and opens the linked task after conversion', async () => {
  const report = {
    id: 'report-1', kind: 'improvement', title: 'Show sync state', description: 'Show if a node is behind.',
    reporter: 'Independent tester', channel: 'mcp', status: 'Received', createdAt: Date.now(),
  }
  const api = {
    mine: async () => [],
    access: async () => ({ reporters: [] }),
    inbox: async () => [report],
    convert: vi.fn(async () => ({ ...report, status: 'Accepted', projectId: 'runtime', task: { id: 'task-1', code: 'RT-1' } })),
  }
  const openTask = vi.fn()
  await act(async () => root.render(<SupportView api={api} projects={[{ id: 'runtime', name: 'Runtime changes' }]} onOpenTask={openTask} />))
  await click('Team inbox')
  expect(host.textContent).toContain('Independent tester · MCP')
  const form = host.querySelector('details form')
  const brief = form.querySelector('textarea')
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(brief, 'Show sync state next to each node.')
    brief.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await submit(form)
  expect(api.convert).toHaveBeenCalledWith('report-1', 'runtime', 'Show sync state', 'Show sync state next to each node.')
  await click('Open task RT-1')
  expect(openTask).toHaveBeenCalledWith('runtime', 'task-1')
})


it('explains self-service reporting in Documentation and only offers reporting to paired users', async () => {
  const open = vi.fn()
  await act(async () => root.render(<DocumentationView initialTopic="support" onOpenSupport={open} />))
  expect(host.querySelector('article h2')?.textContent).toBe('Support')
  expect(host.textContent).toContain('support_report')
  expect(host.textContent).toContain('support_my_reports')
  await click('Open Support')
  expect(open).toHaveBeenCalledOnce()
  await act(async () => root.render(<SupportView api={{ mine: async () => [] }} projects={[]} canTriage={false} onOpenGuide={open} />))
  expect(host.textContent).toContain('New report')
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
