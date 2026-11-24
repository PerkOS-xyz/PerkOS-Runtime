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

function render(projects, onOpenItem = vi.fn(), onOpenProject = vi.fn(), waiting = []) {
  act(() => root.render(<HomeDataPanel projects={projects} waiting={waiting} now={600_000}
    onOpenItem={onOpenItem} onOpenProject={onOpenProject} />))
  return container.querySelector('[aria-label="Project focus"]')
}

const paragraphs = focus => [...focus.querySelectorAll(':scope > p, :scope > div > p')].map(line => line.textContent)
const attention = focus => focus.querySelector('[aria-label="Needs attention"]')
const request = {
  projectId: 'cafe', orgId: 'org-a', taskId: 'task-a', code: 'CAFE-1',
  name: 'Build menu', since: 300_000, reason: 'Needs a decision', action: 'open',
}

it('shows work and completion summaries and opens only the first building task', () => {
  const onOpenItem = vi.fn()
  const focus = render([{ ...project, working: 2, building: [
    { id: 'task-a', code: 'CAFE-1', name: 'Build menu' },
    { id: 'task-b', code: 'CAFE-2', name: 'Build footer' },
  ] }], onOpenItem)
  expect([...focus.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual(['Needs attention', 'Happening now', 'Finished'])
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

it('counts matching requests and puts the oldest action first even with zero problem counts', () => {
  const onOpenItem = vi.fn()
  const focus = render([{
    ...project, building: [{ id: 'building', name: 'Build footer' }],
    home: { problems: { failed: 0, sentBack: 0, mergeBlocked: 0 } },
  }], onOpenItem, vi.fn(), [
    { ...request, taskId: 'newer', name: 'Newer request', since: 540_000 },
    { ...request, projectId: 'other-project', name: 'Other project', since: 0 },
    { ...request, orgId: 'org-b', name: 'Other organization', since: 0 },
    request,
  ])
  expect([...attention(focus).querySelectorAll('p')].map(line => line.textContent)).toEqual([
    '2 requests for you', 'CAFE-1 Build menu', 'Needs a decision · Waiting 5 min',
  ])
  expect(attention(focus).querySelector('ul')).toBeNull()
  const controls = [...focus.querySelectorAll('select, button')]
  expect(controls.map(control => control.matches('select') ? control.getAttribute('aria-label') : control.textContent))
    .toEqual(['Focus project', 'Open task', 'Build footer', 'See project tasks'])
  expect(controls.map(control => control.tabIndex)).toEqual([0, 0, 0, 0])
  act(() => controls[1].click())
  expect(onOpenItem).toHaveBeenCalledExactlyOnceWith(request)
})

it('opens the existing question action for the oldest request', () => {
  const onOpenItem = vi.fn()
  const question = { ...request, taskId: undefined, questionId: 'question-a', reason: 'Question' }
  const section = attention(render([project], onOpenItem, vi.fn(), [question]))
  expect(section.textContent).toContain('1 request for you')
  const action = section.querySelector('button')
  expect(action.textContent).toBe('Open question')
  act(() => action.click())
  expect(onOpenItem).toHaveBeenCalledExactlyOnceWith(question)
})

it('opens the existing external action for a pull request', () => {
  const openExternal = vi.fn()
  vi.stubGlobal('perkos', { openExternal })
  const onOpenItem = vi.fn()
  const pr = { ...request, action: 'open-pull-request', pr: 'https://example.com/pull/1' }
  const action = attention(render([project], onOpenItem, vi.fn(), [pr])).querySelector('button')
  expect(action.textContent).toBe('Open PR')
  act(() => action.click())
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(pr.pr)
  expect(onOpenItem).not.toHaveBeenCalled()
})

it('reports each project issue and opens the project when there are no requests', () => {
  const onOpenProject = vi.fn()
  const section = attention(render([{
    ...project, home: { problems: { failed: 2, sentBack: 1, mergeBlocked: 3 } },
  }], vi.fn(), onOpenProject))
  expect(section.querySelector('p').textContent).toBe('No requests for you.')
  expect([...section.querySelectorAll('li')].map(line => line.textContent)).toEqual(['2 failed', '1 sent back', '3 merge blocked'])
  const action = section.querySelector('button')
  expect(action.textContent).toBe('Open project')
  act(() => action.click())
  expect(onOpenProject).toHaveBeenCalledExactlyOnceWith('cafe', 'org-a')
})

it('shows only the idle request message when issue data is missing', () => {
  const section = attention(render([project]))
  expect(section.textContent).toBe('Needs attentionNo requests for you.')
  expect(section.querySelector('ul, button')).toBeNull()
})
