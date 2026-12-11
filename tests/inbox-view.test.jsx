// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { InboxView } from '../src/renderer/src/inbox/InboxView'
import { collectUpdateDecisions } from '../src/renderer/src/inbox/UpdateDecisionCard'
import { InboxFollowUpError } from '../src/renderer/src/inbox/inboxActions'
import { HomeDecisions } from '../src/renderer/src/home/HomeDecisions'

const review = {
  id: 'review', title: 'Ready for review', business: 'Cafe', project: 'Ordering',
  task: { code: 'OR-12', name: 'Receipt layout' }, computer: 'Studio', since: 300,
  evidence: [{ label: 'Tests', text: 'Receipt tests passed.' }],
  actions: [{ id: 'approve', label: 'Approve and open a pull request' }, { id: 'send-back', label: 'Send back', requiresFeedback: true }],
  destinations: [{ id: 'task', label: 'Open task' }],
}
const question = {
  id: 'question', title: 'Question', business: 'Agency', project: 'Launch',
  computer: 'Laptop', since: 200, detail: 'Which date should we use?',
  destinations: [{ id: 'chat', label: 'Open conversation' }],
}
const proposal = {
  id: 'proposal', title: 'Sparky proposal', computer: 'Studio', since: 100,
  proposal: {
    kind: 'proposal', intro: 'Update the workspace.', available: true,
    rows: [{ label: 'Change the theme', details: ['Use the light theme.'] }],
  },
  actions: [{ id: 'accept', label: 'Do it', disabledReason: 'Confirm on Studio.' }],
}
const plan = {
  id: 'plan', title: 'Plan ready', computer: 'Studio', since: 150,
  actions: [{ id: 'approve', label: 'Approve plan', offersAutoRun: true }],
}

let host, root, callbacks
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  callbacks = { onAction: vi.fn(), onNavigate: vi.fn(), onRetry: vi.fn() }
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const render = (rows, state) => act(async () => root.render(<InboxView snapshot={{ rows, ...state }} {...callbacks} />))
const button = label => [...host.querySelectorAll('button')].find(element => element.textContent === label)
const click = element => act(async () => element.click())

it('opens the selected decision from Home and focuses its current Inbox card', async () => {
  const open = vi.fn()
  const showAll = vi.fn()
  await act(async () => root.render(<HomeDecisions count={9} items={[
    { id: 'review', title: 'OR-12 · Receipt layout', project: 'Ordering', action: 'Approve', waitingTasks: 4 },
    { id: 'permission', title: 'Permission', action: 'Review permission', since: 0 },
  ]} onOpen={open} />))
  expect(host.textContent).toContain('9 pending')
  expect(host.textContent).toContain('4 tasks wait')
  const permission = [...host.querySelectorAll('.home-decision-row')].find(row => row.textContent.includes('Review permission'))
  expect(permission.querySelector('time')).toBeNull()
  expect(permission.textContent).not.toContain('Requested by')
  await click(host.querySelector('.home-decision-row'))
  expect(open).toHaveBeenCalledExactlyOnceWith('review')

  await act(async () => root.render(<InboxView snapshot={{ rows: [review] }} {...callbacks}
    approvalsOnly focusRowId="review" onShowAll={showAll} />))
  expect(host.querySelector('h1').textContent).toBe('Pending decisions')
  expect(document.activeElement.dataset.inboxRow).toBe('review')
  await click(button('Show all Inbox items'))
  expect(showAll).toHaveBeenCalledOnce()
})

it('lists unique manual merge links together and removes the section on reconciliation', async () => {
  const pr = 'https://github.com/o/r/pull/42'
  const manual = { ...review, id: 'manual', project: 'Plugins', manualMergePr: pr }
  await render([manual, { ...manual, id: 'duplicate' }, question])
  const section = host.querySelector('.inbox-manual-merges')
  expect(section.textContent).toContain('Please review these pull requests and merge them if everything looks good.')
  expect(section.querySelectorAll('li')).toHaveLength(1)
  await click(button('Plugins · PR #42'))
  expect(callbacks.onNavigate).toHaveBeenCalledExactlyOnceWith(manual, pr)
  expect(callbacks.onAction).not.toHaveBeenCalled()
  expect(host.querySelector('.inbox-list').children).toHaveLength(1)
  await render([question])
  expect(host.querySelector('.inbox-manual-merges')).toBeNull()
})

it('hides merged and closed pull requests even when a board still requests a manual merge', async () => {
  const pr = (number) => 'https://github.com/o/r/pull/' + number
  const checkPullRequest = vi.fn(async url => {
    if (url === pr(1)) return 'MERGED'
    if (url === pr(2)) return 'CLOSED'
    if (url === pr(3)) return 'OPEN'
    return undefined
  })
  const rows = [1, 2, 3, 4].map(id => ({ ...review, id: String(id), project: 'Plugins', manualMergePr: pr(id) }))
  await act(async () => root.render(<InboxView snapshot={{ rows }} {...callbacks} checkPullRequest={checkPullRequest} />))
  expect(checkPullRequest).toHaveBeenCalledTimes(4)
  expect(button('Plugins · PR #1')).toBeUndefined()
  expect(button('Plugins · PR #2')).toBeUndefined()
  expect(button('Plugins · PR #3')).toBeTruthy()
  expect(button('Plugins · PR #4').parentElement.textContent).toContain('Status unavailable')
})

it('renders a single ordered list with business, task and computer context, expandable evidence and proposals', async () => {
  await render([review, question, proposal])
  const rows = [...host.querySelector('ol').children]
  expect(rows.map(row => row.querySelector('h2').textContent)).toEqual(['Ready for review', 'Question', 'Sparky proposal'])
  const context = row => [...row.querySelectorAll('.inbox-context span')].map(span => span.textContent)
  expect(context(rows[0])).toEqual(['Cafe', 'Ordering', 'OR-12 · Receipt layout', 'Studio'])
  expect(context(rows[1])).toEqual(['Agency', 'Launch', 'Laptop'])
  expect(rows[0].querySelector('time').dateTime).toBe(new Date(review.since).toISOString())
  for (const [row, label, content] of [
    [rows[0], 'Review evidence', 'Receipt tests passed.'],
    [rows[1], 'Request details', 'Which date should we use?'],
    [rows[2], 'Proposal preview', 'Change the theme'],
  ]) {
    const disclosure = row.querySelector('details')
    expect(disclosure.open).toBe(false)
    expect(disclosure.querySelector('summary').textContent).toBe(label)
    await click(disclosure.querySelector('summary'))
    expect(disclosure.open).toBe(true)
    expect(disclosure.textContent).toContain(content)
  }
  expect(callbacks.onAction).not.toHaveBeenCalled()
  await click(button('Open task'))
  await click(button('Open conversation'))
  expect(callbacks.onNavigate.mock.calls).toEqual([[review, 'task'], [question, 'chat']])
  const blocked = button('Do it')
  expect(blocked.getAttribute('aria-disabled')).toBe('true')
  expect(document.getElementById(blocked.getAttribute('aria-describedby')).textContent).toBe('Confirm on Studio.')
  await click(blocked)
  expect(callbacks.onAction).not.toHaveBeenCalled()
})

it('labels required feedback, rejects whitespace and passes a trimmed note only to send back', async () => {
  await render([review])
  const feedback = host.querySelector('textarea')
  const sendBack = button('Send back')
  expect(feedback.labels[0].textContent).toBe('Feedback (required to send back)')
  expect(feedback.required).toBe(true)
  const change = value => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(feedback, value)
    feedback.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await change('   ')
  expect(sendBack.getAttribute('aria-disabled')).toBe('true')
  await click(sendBack)
  expect(callbacks.onAction).not.toHaveBeenCalled()
  await change('  Fix the alignment.  ')
  expect(sendBack.getAttribute('aria-disabled')).toBe('false')
  await click(sendBack)
  await click(button('Approve and open a pull request'))
  expect(callbacks.onAction.mock.calls).toEqual([
    [review, review.actions[1], { feedback: 'Fix the alignment.' }],
    [review, review.actions[0], {}],
  ])
})

it('passes the auto-run choice, blocks duplicate submissions and announces errors', async () => {
  let reject
  callbacks.onAction.mockImplementation(() => new Promise((_, fail) => { reject = fail }))
  await render([plan])
  const checkbox = host.querySelector('input[type=checkbox]')
  expect(checkbox.labels[0].textContent).toContain('Start work automatically after approval')
  expect(checkbox.checked).toBe(false)
  await click(checkbox)
  const approve = button('Approve plan')
  await click(approve)
  await click(approve)
  expect(callbacks.onAction.mock.calls).toEqual([[plan, plan.actions[0], { autoRun: true }]])
  expect(approve.getAttribute('aria-disabled')).toBe('true')
  expect(host.querySelector('[role=status]').textContent).toBe('Submitting decision…')
  await act(async () => reject(new Error('The request changed.')))
  expect(host.querySelector('[role=alert]').textContent).toBe('The request changed.')
  expect(approve.getAttribute('aria-disabled')).toBe('false')
})

it('keeps available rows in incomplete results and distinguishes loading and empty states', async () => {
  await render([], { loading: true })
  expect(host.querySelector('[role=status]').textContent).toContain('Checking')
  expect(host.textContent).not.toContain('No Inbox items')
  await render([review], { unavailableComputers: ['Laptop', 'Desk'] })
  expect(host.querySelector('[role=status]').textContent).toBe('Could not check Laptop, Desk.')
  expect(host.querySelector('li h2').textContent).toBe(review.title)
  await click(button('Retry'))
  expect(callbacks.onRetry).toHaveBeenCalledOnce()
  await render([], { unavailableComputers: ['Laptop'] })
  expect(host.textContent).toContain('No Inbox items from the computers checked.')
  await render([])
  expect(host.textContent).toContain('No Inbox items.')
})

it('moves focus to the next row and then to the heading as focused rows resolve', async () => {
  await render([review, question])
  callbacks.onAction.mockImplementation(() => root.render(<InboxView snapshot={{ rows: [question] }} {...callbacks} />))
  const approve = button('Approve and open a pull request')
  approve.focus()
  await click(approve)
  expect(document.activeElement).toBe(host.querySelector('li'))
  await render([])
  expect(document.activeElement).toBe(host.querySelector('h1'))
})

it('leaves focus on Retry when a background refresh resolves a row', async () => {
  await render([review, question], { unavailableComputers: ['Laptop'] })
  button('Open task').focus()
  const retry = button('Retry')
  retry.focus()
  await render([question], { unavailableComputers: ['Laptop'] })
  expect(document.activeElement).toBe(retry)
})

it('keeps settlement retry available after refresh removes the decided row', async () => {
  const retry = vi.fn().mockRejectedValueOnce(new Error('Still offline.')).mockResolvedValueOnce(undefined)
  callbacks.onAction.mockRejectedValue(new InboxFollowUpError('Task saved. Reminder still open.', retry))
  await render([review])
  await click(button('Approve and open a pull request'))
  expect(button('Approve and open a pull request').getAttribute('aria-disabled')).toBe('true')
  await render([])
  expect(host.querySelector('[role=alert]').textContent).toBe('Task saved. Reminder still open.')
  await click(button('Retry follow-up'))
  expect(host.querySelector('[role=alert]').textContent).toBe('Still offline.')
  await click(button('Retry follow-up'))
  expect(button('Retry follow-up')).toBeUndefined()
  expect(callbacks.onAction).toHaveBeenCalledOnce()
})

it('clears feedback when the same row receives a new review revision', async () => {
  const decision = { kind: 'task', choice: 'send-back', nodeId: 'studio', projectId: 'p', taskId: 't', revision: 'first' }
  const action = { id: 'send-back', label: 'Send back', decision }
  await render([{ ...review, actions: [action] }])
  const feedback = host.querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(feedback, 'Fix the first revision.')
    feedback.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(button('Send back').getAttribute('aria-disabled')).toBe('false')
  await render([{ ...review, actions: [{ ...action, decision: { ...decision, revision: 'second' } }] }])
  expect(feedback.value).toBe('')
  expect(button('Send back').getAttribute('aria-disabled')).toBe('true')
})


it('groups the exact release once and approves only explicitly selected online computers', async () => {
  const release = { repository: 'perkos-xyz/perkos-runtime', commit: 'a'.repeat(40) }
  const waiting = { updateRelease: release, updateWaitReason: 'approval', version: '0.0.100' }
  const updates = collectUpdateDecisions('local', { ...waiting, name: 'Laptop', updatePendingSince: 400 }, [
    { ...waiting, id: 'studio', name: 'Mac Studio', state: 'online', canApproveUpdateRelease: true, updatePendingSince: 300 },
    { ...waiting, id: 'mini', name: 'Mac mini', state: 'offline', canApproveUpdateRelease: false },
    { ...waiting, id: 'preparing', name: 'Preparing', state: 'online', updateWaitReason: 'preparing', updatePendingSince: 100 },
    { ...waiting, id: 'current', name: 'Already installed', state: 'online', versionCommit: release.commit, updatePendingSince: 200 },
  ])
  expect(updates[0].since).toBe(300)
  const approveUpdateRelease = vi.fn().mockResolvedValue([{ id: 'studio', name: 'Mac Studio', answer: 'after-runs' }])
  vi.stubGlobal('perkos', { nodes: { approveUpdateRelease } })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(7 * 60_000 + 300)
  try {
    await act(async () => root.render(<InboxView snapshot={{ rows: [] }} updates={updates} {...callbacks} approvalsOnly
      focusRowId={updates[0].id} />))
  } finally { clock.mockRestore() }
  expect(host.querySelectorAll('.inbox-update')).toHaveLength(1)
  const date = host.querySelector('.inbox-update time')
  expect(date.dateTime).toBe(new Date(300).toISOString())
  expect(date.title).toBe(new Date(300).toLocaleString())
  expect(date.textContent).toBe('7 min ago')
  expect(document.activeElement.dataset.inboxRow).toBe(updates[0].id)
  expect(host.textContent).toContain(release.commit)
  expect(host.textContent).not.toContain('Already installed')
  const [laptop, studio, mini] = host.querySelectorAll('input[type=checkbox]')
  expect(laptop.checked).toBe(false)
  expect(mini.disabled).toBe(true)
  expect(button('Review and approve update').disabled).toBe(true)
  await click(studio)
  await click(button('Review and approve update'))
  expect(approveUpdateRelease).toHaveBeenCalledExactlyOnceWith(release, ['studio'])
  expect(host.textContent).toContain('Approved · waiting for current work')

  await act(async () => root.render(<InboxView snapshot={{ rows: [] }} updates={[{ ...updates[0], since: undefined }]} {...callbacks} />))
  expect(host.querySelector('.inbox-update time')).toBeNull()
})
