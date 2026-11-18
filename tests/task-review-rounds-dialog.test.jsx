// @vitest-environment jsdom
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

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
