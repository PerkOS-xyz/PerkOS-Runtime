// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeDataPanel } from '../src/renderer/src/home/HomeDataPanel'

const project = {
  projectId: 'cafe', orgId: 'org-a', name: 'Cafe', total: 6,
  done: 3, doneToday: 3, review: 0, working: 1, at: 10,
}
let root
let container

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

function render(projects, onOpenItem = vi.fn(), onOpenProject = vi.fn()) {
  act(() => root.render(<HomeDataPanel projects={projects} waiting={[]} now={10}
    onOpenItem={onOpenItem} onOpenProject={onOpenProject} />))
  return container.querySelector('[aria-label="Project focus"]')
}

const paragraphs = focus => [...focus.querySelectorAll('p')].map(line => line.textContent)

it('shows work and completion summaries and opens only the first building task', () => {
  const onOpenItem = vi.fn()
  const focus = render([{ ...project, working: 2, building: [
    { id: 'task-a', code: 'CAFE-1', name: 'Build menu' },
    { id: 'task-b', code: 'CAFE-2', name: 'Build footer' },
  ] }], onOpenItem)
  expect([...focus.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual(['Happening now', 'Finished'])
  expect(paragraphs(focus)).toEqual(['2 tasks building · none in review', '3 tasks finished today', '3 of 6 finished overall'])
  const buttons = [...focus.querySelectorAll('button')]
  expect(buttons.map(button => button.textContent)).toEqual(['CAFE-1 Build menu', 'See project tasks'])
  act(() => buttons[0].click())
  expect(onOpenItem).toHaveBeenCalledExactlyOnceWith({
    projectId: 'cafe', orgId: 'org-a', taskId: 'task-a', name: 'Build menu', reason: 'Building', since: 10, action: 'open',
  })
  expect(focus.querySelector('[aria-label="Task flow"]')).toBeNull()
  expect(focus.textContent).not.toContain('%')
})

it('updates the summaries and project action when the picker changes', () => {
  const onOpenProject = vi.fn()
  const focus = render([project, {
    ...project, projectId: 'research', orgId: 'org-b', name: 'Research',
    total: 5, done: 2, doneToday: 0, working: 0, review: 1,
  }], vi.fn(), onOpenProject)
  expect(paragraphs(focus)[0]).toBe('1 task building · none in review')
  expect(focus.querySelectorAll('button')).toHaveLength(1)
  const picker = focus.querySelector('select')
  act(() => {
    picker.value = 'research'
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(paragraphs(focus)).toEqual([
    '1 task in review. No tasks building.', '2 tasks queued.', 'No tasks finished today', '2 of 5 finished overall',
  ])
  const action = focus.querySelector('button')
  expect(action.textContent).toBe('See project tasks')
  act(() => action.click())
  expect(onOpenProject).toHaveBeenCalledExactlyOnceWith('research', 'org-b')
})

it('shows queued work for an idle project and omits it when everything is finished', () => {
  const idle = { ...project, total: 4, working: 0, doneToday: 1 }
  expect(paragraphs(render([idle]))).toEqual([
    'No work in progress.', '1 task queued.', '1 task finished today', '3 of 4 finished overall',
  ])
  expect(paragraphs(render([{ ...idle, done: 4, doneToday: 0 }]))).toEqual([
    'No work in progress.', 'No tasks finished today', '4 of 4 finished overall',
  ])
})

it('shows an empty state when there are no project choices', () => {
  const focus = render([])
  expect(paragraphs(focus)).toEqual(['No projects yet.'])
  expect(focus.querySelector('select, button')).toBeNull()
})
