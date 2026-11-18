// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

let root, node
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  node = document.createElement('div')
  document.body.appendChild(node)
  root = createRoot(node)
})
afterEach(() => { act(() => root?.unmount()); node.remove(); vi.unstubAllGlobals() })

const crews = [{ nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents: [{ id: 'ag1', name: 'Claude', role: 'coder' }] }]

async function mount(task, extra = {}) {
  window.perkos = {
    tasks: {
      create: vi.fn(async f => ({ ...f, id: 'new' })),
      update: vi.fn(async (id, f) => ({ id, ...f })),
      approve: vi.fn(async () => {}),
      note: vi.fn(async () => {}),
      sendBack: vi.fn(async () => {}),
      reviewAgain: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
  }
  await act(async () => root.render(
    <TaskDialog task={task} tasks={[]} projectId="p1" crews={crews} onClose={vi.fn()} {...extra} />
  ))
}

it('header holds the title and stays outside the scrollable main area', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1' }
  await mount(task)
  const header = node.querySelector('.task-dialog-header')
  const main = node.querySelector('.task-dialog-main')
  expect(header).not.toBeNull()
  expect(main).not.toBeNull()
  expect(main.contains(header)).toBe(false)
  expect(header.querySelector('h2').textContent).toContain('TASK-1')
  expect(header.querySelector('h2').textContent).toContain('Fix login')
})

it('header holds the approve and send back actions when in review', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1' }
  await mount(task)
  const header = node.querySelector('.task-dialog-header')
  const buttons = [...header.querySelectorAll('button')].map(b => b.textContent)
  expect(buttons.some(t => t.includes('Approve'))).toBe(true)
  expect(buttons.some(t => t === 'Send back')).toBe(true)
})

it('side column holds agent, blocked-by, priority and column', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Backlog', projectId: 'p1' }
  await mount(task)
  const side = node.querySelector('.task-dialog-side')
  expect(side.querySelector('#task-agent')).not.toBeNull()
  expect(side.querySelector('#task-parents')).not.toBeNull()
  expect(side.querySelector('[aria-labelledby="task-priority-label"]')).not.toBeNull()
  expect(side.querySelector('#task-status')).not.toBeNull()
})

it('footer holds Delete, Cancel and Save', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Backlog', projectId: 'p1' }
  await mount(task)
  const footer = node.querySelector('.task-dialog-footer')
  const texts = [...footer.querySelectorAll('button')].map(b => b.textContent)
  expect(texts.some(t => t.includes('Delete'))).toBe(true)
  expect(texts.some(t => t === 'Cancel')).toBe(true)
  expect(texts.some(t => t === 'Save')).toBe(true)
})

it('footer holds Cancel and Add task for a new task (no delete)', async () => {
  await mount(undefined)
  const footer = node.querySelector('.task-dialog-footer')
  const texts = [...footer.querySelectorAll('button')].map(b => b.textContent)
  expect(texts.some(t => t.includes('Delete'))).toBe(false)
  expect(texts.some(t => t === 'Cancel')).toBe(true)
  expect(texts.some(t => t === 'Add task')).toBe(true)
})

it('loads and displays the saved prompt and full diff only when review evidence opens', async () => {
  const review = { id: 'r1', round: 1, agentName: 'Claude', nodeName: 'Here', state: 'approved', note: 'Ready', createdAt: Date.now() }
  await mount({ id: 't1', name: 'Fix', status: 'Review', projectId: 'p1', reviews: [review] })
  const evidence = { prompt: 'Review this exact change', diff: '+'.repeat(40_000) }
  const load = vi.fn(async () => evidence)
  window.perkos.tasks.reviewEvidence = load
  expect(load).not.toHaveBeenCalled()
  const disclosure = [...node.querySelectorAll('details')].find(detail => detail.querySelector('summary')?.textContent === 'Review evidence')
  expect(disclosure).toBeDefined()
  await act(async () => {
    disclosure.open = true
    disclosure.dispatchEvent(new Event('toggle'))
  })
  expect(load).toHaveBeenCalledWith('t1', 'r1')
  expect([...disclosure.querySelectorAll('pre')].map(pre => pre.textContent)).toEqual([evidence.prompt, evidence.diff])
})

it('older review rounds are folded in details, the latest round is open', async () => {
  const reviews = [
    { id: 'r1', round: 1, agentName: 'Claude', nodeName: 'Here', state: 'sent back', note: 'First attempt', createdAt: Date.now() },
    { id: 'r2', round: 2, agentName: 'Claude', nodeName: 'Here', state: 'approved', note: 'Second attempt', createdAt: Date.now() },
  ]
  const task = { id: 't1', code: 'TASK-1', name: 'Fix', status: 'Done', result: 'done', reviews, projectId: 'p1' }
  await mount(task)
  const main = node.querySelector('.task-dialog-main')
  const detailsEls = main.querySelectorAll('details.review-round-folded')
  expect(detailsEls.length).toBe(1)
  expect(detailsEls[0].querySelector('summary').textContent).toContain('Round 1')
  // latest round (r2) is a plain div, not details
  expect(main.querySelector('.review-round')).not.toBeNull()
  expect(main.querySelector('.review-round').textContent).toContain('Round 2')
})

it('shows the multipart count, files, verdicts, reviewers and durations', async () => {
  const reviews = ['approved', 'sent back'].map((state, index) => ({
    id: `part-${index}`, round: 1, agentName: 'Claude', nodeName: 'Here', state,
    note: 'Checked', createdAt: 1000, startedAt: 1000, finishedAt: 3000,
    part: { group: 'group', index: index + 1, total: 2, files: [`file-${index}.css`] },
  }))
  reviews[0].parts = reviews.map(review => ({
    files: review.part.files, state: review.state, reviewer: review.agentName, node: review.nodeName, durationMs: 2000,
  }))
  await mount({ id: 't1', code: 'TASK-1', name: 'Tokens', status: 'Review', reviews, projectId: 'p1' })
  expect(node.textContent).toContain('Reviewed in 2 parts')
  expect(node.querySelector('ol').textContent).toContain('Part 1 of 2 · file-0.css · approved · 2s')
  expect(node.querySelector('ol').textContent).toContain('Part 2 of 2 · file-1.css · sent back · 2s')
  expect(node.textContent).toContain('Claude on Here')
})

it('clicking a folded review round opens it', async () => {
  const reviews = [
    { id: 'r1', round: 1, agentName: 'Claude', nodeName: 'Here', state: 'sent back', note: 'First attempt', createdAt: Date.now() },
    { id: 'r2', round: 2, agentName: 'Claude', nodeName: 'Here', state: 'approved', note: 'Second attempt', createdAt: Date.now() },
  ]
  const task = { id: 't1', code: 'TASK-1', name: 'Fix', status: 'Done', result: 'done', reviews, projectId: 'p1' }
  await mount(task)
  const details = node.querySelector('details.review-round-folded')
  expect(details.open).toBe(false)
  await act(async () => details.querySelector('summary').click())
  expect(details.open).toBe(true)
})

it('agent and task fields still in side column for new tasks', async () => {
  await mount(undefined)
  const side = node.querySelector('.task-dialog-side')
  expect(side.querySelector('#task-agent')).not.toBeNull()
  expect(side.querySelector('#task-parents')).not.toBeNull()
  expect(side.querySelector('#task-status')).not.toBeNull()
})

it('task name and prompt inputs are in the main column', async () => {
  await mount(undefined)
  const main = node.querySelector('.task-dialog-main')
  expect(main.querySelector('#task-name')).not.toBeNull()
  expect(main.querySelector('#task-prompt')).not.toBeNull()
})

it('header has data-failed="true" when a check failed', async () => {
  const task = {
    id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1',
    proof: [
      { label: 'typecheck', command: 'npm run typecheck', status: 'failed' },
      { label: 'tests', command: 'npm test', status: 'passed' },
    ],
  }
  await mount(task)
  const header = node.querySelector('.task-dialog-header')
  expect(header.getAttribute('data-failed')).toBe('true')
})

it('Done task opens with Task and What to do folded under Edit the task', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Done', result: 'done', projectId: 'p1' }
  await mount(task)
  const main = node.querySelector('.task-dialog-main')
  const details = main.querySelector('details.task-edit')
  expect(details).not.toBeNull()
  expect(details.open).toBe(false)
  expect(details.querySelector('#task-name')).not.toBeNull()
  expect(details.querySelector('#task-prompt')).not.toBeNull()
})

it('header and footer are outside the scrolling body regardless of viewport', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix', status: 'Backlog', projectId: 'p1' }
  await mount(task)
  const body = node.querySelector('.task-dialog-body')
  const header = node.querySelector('.task-dialog-header')
  const footer = node.querySelector('.task-dialog-footer')
  expect(body.contains(header)).toBe(false)
  expect(body.contains(footer)).toBe(false)
})

it.each(['In progress', 'Review'])('shows the agent note controls and queued history in %s', async status => {
  await mount({ id: 't1', name: 'Work', projectId: 'p1', status, notes: [{ id: 'n1', text: 'Keep the title', author: 'The person', at: 1, state: 'queued' }] })
  expect(node.textContent).toContain('Note to the agent')
  expect(node.textContent).toContain('Queued for the next run')
  expect(node.textContent).toContain('Keep the title')
  const label = [...node.querySelectorAll('label')].find(label => label.textContent.includes('Note to the agent'))
  const textarea = label.querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Use blue')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const send = [...node.querySelectorAll('button')].find(button => button.textContent === 'Send note')
  await act(async () => send.click())
  expect(window.perkos.tasks.note).toHaveBeenCalledWith('t1', 'Use blue', false)
})
