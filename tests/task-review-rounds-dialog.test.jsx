// @vitest-environment jsdom
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

it('shows the newest person note above review rounds', () => {
  const task = {
    id: 't', name: 'Task', projectId: 'project', status: 'Review',
    notes: [
      { id: 'n1', text: 'Older permission', author: 'person:window', at: 1, state: 'delivered' },
      { id: 'n2', text: 'You may also change b.ts.', author: 'computer:mac/person:Phone', at: 2, state: 'recorded', kind: 'send-back' },
      { id: 'n3', text: 'Check again', author: 'sparky', at: 3, state: 'queued' },
    ],
    reviews: [{ id: 'r1', round: 1, state: 'sent back', agentName: 'Reviewer', nodeName: 'Here', createdAt: 3, note: 'Missing test' }],
  }
  const node = document.createElement('div')
  node.innerHTML = renderToStaticMarkup(<TaskDialog task={task} tasks={[task]} projectId="project" crews={[]} onClose={() => {}} />)
  const rounds = node.querySelector('[aria-label="Review rounds"]')
  expect(rounds.children[1].textContent).toBe('Latest person noteYou may also change b.ts.')
  expect(rounds.children[2].querySelector('pre').textContent).toBe('Missing test')
})

it('marks only the uncounted send-back in Review rounds', () => {
  const task = {
    id: 't', code: 'TASK-1', name: 'Task', projectId: 'project', status: 'Review', uncountedReviews: ['r1'],
    reviews: [
      { id: 'r1', round: 1, state: 'sent back', agentName: 'Reviewer', nodeName: 'Here', createdAt: 1, note: 'Publication only', reasons: ['commit-pr'] },
      { id: 'r2', round: 1, state: 'sent back', agentName: 'Reviewer', nodeName: 'Here', createdAt: 2, note: 'Missing test', reasons: ['own-tests'] },
    ],
  }
  const node = document.createElement('div')
  node.innerHTML = renderToStaticMarkup(<TaskDialog task={task} tasks={[task]} projectId="project" crews={[]} onClose={() => {}} />)
  const rounds = node.querySelector('[aria-label="Review rounds"]')
  const uncounted = rounds.querySelector('details')
  expect(uncounted.querySelector('summary').textContent).toContain('not counted')
  expect(uncounted.querySelector('pre').textContent).toBe('Publication only')
  const counted = rounds.querySelector('.review-round')
  expect(counted.querySelector('p').textContent).not.toContain('not counted')
  expect(counted.querySelector('pre').textContent).toBe('Missing test')
})
