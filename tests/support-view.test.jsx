// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DocumentationView, ExternalSupport, SupportView } from '../src/renderer/src/support/SupportView'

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
  await act(async () => root.render(<DocumentationView onOpenSupport={open} />))
  expect(host.textContent).toContain('Report a bug or suggest an improvement')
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
