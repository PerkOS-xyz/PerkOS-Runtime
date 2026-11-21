// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

const css = readFileSync('src/renderer/src/styles.css', 'utf8')

let root, node
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  node = document.createElement('div')
  document.body.appendChild(node)
  root = createRoot(node)
})
afterEach(() => { act(() => root?.unmount()); node.remove(); vi.unstubAllGlobals() })

const crews = [{ nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents: [{ id: 'ag1', name: 'Claude', role: 'coder' }] }]

it.each([['failed', false], ['queued', true], ['working', true]])('allows file editing according to dispatch state %s while In progress', async (dispatchState, blocked) => {
  await mount({ id: 't1', name: 'Fix login', status: 'In progress', dispatchState, projectId: 'p1' })
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([{ name: 'one.txt', path: 'one.txt', kind: 'file' }])
  window.perkos.tasks.file = vi.fn().mockResolvedValue({ path: 'one.txt', text: 'hello', hash: 'current' })
  const click = text => act(async () => [...node.querySelectorAll('button')].find(button => button.textContent.includes(text)).click())
  await click('All files')
  await click('one.txt')
  expect([...node.querySelectorAll('button')].find(button => button.textContent === 'Edit').disabled).toBe(blocked)
})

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

it('labels unavailable captures separately from failed checks', async () => {
  await mount({ id: 't1', name: 'Settings proof', status: 'Review', projectId: 'p1', proof: [
    { label: 'Tests', command: 'npm test', status: 'failed', at: 1 },
    { label: 'Screenshot 1', command: 'npm run shot', status: 'skipped', at: 2, captureToolFailure: 'Render frame disposed' },
  ] })
  expect([...node.querySelectorAll('.task-summary-checks')].map(line => line.textContent)).toEqual([
    '1 of 1 check failed', '1 capture could not be taken',
  ])
  expect(node.querySelector('.proof-list').textContent).toContain('Could not capture (tool)')
})

it('shows the current Review pace in the summary and the completed round duration in its headline', async () => {
  const min = 60_000
  const now = Date.now()
  const review = { id: 'r1', round: 1, agentName: 'Reviewer', nodeName: "Taylor's Mac mini", state: 'sent back', note: '', createdAt: now - 80 * min, startedAt: now - 79 * min, finishedAt: now - 75 * min }
  await mount({ id: 't1', name: 'Fix login', status: 'Review', projectId: 'p1', statusAt: now - 70 * min, reviewRounds: 1, reviews: [review] }, { reviewTypical: 54 * min })
  expect(node.querySelector('.task-summary-line').textContent).toContain('Round 2 of 3 · in Review 1 h 10 min (typical 54 min)')
  expect(node.querySelector('.review-round > p').textContent).toBe('Round 1 · Reviewer on Mac mini · sent back · 4 min')
})

it('the Actions section holds the approve and send back actions when in review, not the header', async () => {
  const task = { id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1' }
  await mount(task)
  const actions = node.querySelector('.task-dialog-actions')
  const buttons = [...actions.querySelectorAll('button')].map(b => b.textContent)
  expect(buttons.some(t => t.includes('Approve'))).toBe(true)
  expect(buttons.some(t => t === 'Send back')).toBe(true)
  expect(node.querySelector('.task-dialog-header').querySelector('button')).toBeNull()
  expect(actions.nextElementSibling.className).toBe('task-dialog-main')
})

it('the Actions section says what to do when no button shows', async () => {
  await mount(undefined)
  expect(node.querySelector('.task-dialog-actions').textContent).toContain('Choose an agent below to start this task.')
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

it('Actions section has data-failed="true" when a check failed', async () => {
  const task = {
    id: 't1', code: 'TASK-1', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1',
    proof: [
      { label: 'typecheck', command: 'npm run typecheck', status: 'failed' },
      { label: 'tests', command: 'npm test', status: 'passed' },
    ],
  }
  await mount(task)
  expect(node.querySelector('.task-dialog-actions').getAttribute('data-failed')).toBe('true')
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

it('a long reviewer notice is two lines high with its full text in the title, and the dialog has nothing before its Actions', async () => {
  const { WorkNotice } = await import('../src/renderer/src/work/WorkNotice')
  const long = 'The reviewer asks you to look: ' + Array.from({ length: 10 }, (_, i) => `line ${i} of the note`).join('\n')
  await mount({ id: 't1', code: 'TASK-86', name: 'Fix login', status: 'Review', result: 'done', projectId: 'p1', reviewNotice: long })
  expect(node.querySelector('.task-dialog-body').firstElementChild.className).toBe('task-dialog-actions')
  expect(node.querySelector('.task-dialog-header').nextElementSibling.querySelector('.notice')).toBeNull()
  expect(node.querySelector('.task-dialog').firstElementChild.className).toBe('task-dialog-header')
  const holder = document.createElement('div')
  document.body.appendChild(holder)
  const other = createRoot(holder)
  await act(async () => other.render(<WorkNotice text={long} />))
  expect(holder.querySelector('.notice').getAttribute('title')).toBe(long)
  expect(holder.querySelector('.notice').classList.contains('work-notice')).toBe(true)
  await act(async () => other.render(<WorkNotice text={long} reason="own tests" />))
  expect(holder.querySelector('.option-tag').textContent).toBe('own tests')
  act(() => other.unmount())
  holder.remove()
  expect(css).toMatch(/\.work-notice \{[^}]*-webkit-line-clamp: 2/)
  expect(css).not.toMatch(/\.notice \{[^}]*-webkit-line-clamp/)
})

it('tags categorized review rounds with only their primary reason', async () => {
  const review = { state: 'sent back', note: 'Fix it.', agentName: 'Reviewer', nodeName: 'Laptop', createdAt: 1 }
  await mount({ id: 't1', name: 'Work', projectId: 'p1', status: 'Review', reviews: [
    { ...review, id: 'old', round: 1 },
    { ...review, id: 'new', round: 2, reasons: ['own-tests', 'defect'] },
  ] })
  expect(node.querySelector('.review-round-folded .option-tag')).toBeNull()
  expect(node.querySelector('.review-round .option-tag').textContent).toBe('own tests')
})

it.each(['In progress', 'Review'])('shows the agent note controls and queued history in %s', async status => {
  await mount({ id: 't1', name: 'Work', projectId: 'p1', status, notes: [{ id: 'n1', text: 'Keep the title', author: 'The person', at: 1, state: 'queued' }] })
  expect(node.textContent).toContain('Note to the agent')
  expect(node.textContent).toContain('Queued for the next run')
  expect(node.textContent).toContain('Keep the title')
  const textarea = node.querySelector('.task-dialog-main .field textarea#task-agent-note')
  const label = textarea.labels[0]
  expect(label.textContent).toBe('Note to the agent')
  expect(label.nextElementSibling).toBe(textarea)
  expect(textarea.rows).toBe(3)
  expect(css).toMatch(/\.task-agent-note textarea \{[^}]*width: 100%;[^}]*min-height: 0;/)
  const actions = textarea.nextElementSibling
  expect(actions.className).toBe('task-agent-note-actions')
  expect(css).toMatch(/\.task-agent-note-actions \{[^}]*flex-wrap: wrap;[^}]*justify-content: flex-end;/)
  const buttons = [...actions.querySelectorAll('button')]
  expect(buttons.map(button => button.textContent)).toEqual(['Send note', 'Stop and restart with this note'])
  for (const [index, button] of buttons.entries()) {
    expect(button.disabled).toBe(true)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Use blue')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button.click())
    expect(window.perkos.tasks.note).toHaveBeenNthCalledWith(index + 1, 't1', 'Use blue', index === 1)
  }
})

it('scrolls the wide Actions column independently and reserves 120px for the side column', () => {
  const wide = css.split('@media (max-width: 900px) {')[0]
  expect(wide).toMatch(/\.task-dialog-actions \{[^}]*overflow-y: auto/)
  expect(wide).toMatch(/\.task-dialog-body \{[^}]*grid-template-rows: [^;]*minmax\(120px, 1fr\)/)
})

it('pins the wrapping Actions first in the narrow body and keeps its buttons in tab order', async () => {
  await mount({ id: 't1', name: 'Fix', status: 'Review', result: 'done', projectId: 'p1', reviewNotice: 'Reviewer stopped.' })
  const narrow = css.split('@media (max-width: 900px) {')[1].split('@media')[0]
  expect(narrow).toMatch(/\.task-dialog-actions \{[^}]*position: sticky; top: 0;[^}]*flex-flow: row wrap/)
  const actions = node.querySelector('.task-dialog-body').firstElementChild
  expect(actions.className).toBe('task-dialog-actions')
  expect(actions.querySelector('#' + actions.getAttribute('aria-labelledby')).textContent).toBe('Actions')
  const buttons = [...actions.querySelectorAll('button')]
  expect(buttons.map(button => button.textContent)).toEqual(['Approve', 'Review again', 'Send back'])
  for (const button of buttons) {
    expect(button.tabIndex).toBe(0)
    expect(button.disabled).toBe(false)
    button.focus()
    expect(document.activeElement).toBe(button)
  }
})
