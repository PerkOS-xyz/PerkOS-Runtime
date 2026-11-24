// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { HomeDataPanel } from '../src/renderer/src/home/HomeDataPanel'

it('shows live tasks by computer and opens the selected task in its project', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const open = vi.fn()
  const cards = ['Check the menu', 'Fix the footer', 'Write the copy', 'Add photos', 'Update the links', 'Check mobile', 'Waiting'].map((name, index) => ({
    id: `task-${index}`, code: `CAFE-${index + 1}`, name, status: index === 6 ? 'Backlog' : 'In progress',
  }))
  const agentOn = (card, id = card.id) => ({ id, task: { code: card.code, name: card.name, column: card.status } })
  const computers = [
    { id: 'local', name: 'Mac Studio', agents: [...cards.slice(0, 2).map(card => agentOn(card)), agentOn(cards[0], 'another-agent')], builderSlots: { used: 1, allowed: 3 } },
    { id: 'idle', name: 'Mac mini', agents: [{ task: null }], builderSlots: { used: 0, allowed: 2 }, idleReason: 'No task is ready to build' },
    { id: 'remote', name: 'MacBook', agents: cards.slice(2, 6).map(card => agentOn(card)), builderSlots: { used: 4, allowed: 4 } },
  ]
  const openTaskGroups = [
    { computerId: 'remote', tasks: cards.slice(2, 6) },
    { computerId: 'local', tasks: [...cards.slice(0, 2), cards[6]] },
  ]
  const projects = [{ projectId: 'cafe', orgId: 'o1', name: 'Cafe', total: 7, working: 6, done: 0, review: 0, at: 1 }]
  const graph = { links: cards.map(card => ({ source: `task:${card.id}`, target: 'project:cafe', kind: 'on' })) }

  try {
    act(() => root.render(<HomeDataPanel computers={computers} openTaskGroups={openTaskGroups} graph={graph}
      projects={projects} waiting={[]} now={2} onOpenItem={open} onOpenProject={vi.fn()} />))
    const [local, idle, remote] = container.querySelectorAll('.home-computers > li')
    const taskButtons = tile => [...tile.querySelectorAll('.home-computer-tasks button')]
    expect(local.firstElementChild.textContent).toBe('Mac Studio')
    expect(local.textContent).toContain('This computer')
    expect(container.textContent.match(/This computer/g)).toHaveLength(1)
    expect(local.textContent).toContain('Working on 2 tasks')
    expect(taskButtons(local).map(button => button.textContent)).toEqual(['CAFE-1 Check the menu', 'CAFE-2 Fix the footer'])
    expect(local.querySelector('.home-slots').textContent).toBe('1 of 3 builders busy')
    expect(local.querySelector('.home-gauge').previousElementSibling).toBe(local.querySelector('.home-slots'))

    expect(idle.textContent).toContain('Idle')
    expect(idle.textContent).toContain('No task is ready to build')
    expect(remote.textContent).toContain('Working on 4 tasks')
    expect(taskButtons(remote).map(button => button.textContent)).toEqual(['CAFE-3 Write the copy', 'CAFE-4 Add photos', 'CAFE-5 Update the links'])
    expect(remote.querySelector('.home-computer-tasks').lastElementChild.textContent).toBe('+ 1 more')

    act(() => taskButtons(local)[1].click())
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: 'cafe', orgId: 'o1', taskId: 'task-1', action: 'open' }))
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('keeps project alerts separate from Inbox approvals and opens the right destinations', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const coordination = { act: vi.fn().mockResolvedValue(undefined), done: vi.fn().mockResolvedValue(undefined) }
  vi.stubGlobal('perkos', { coordination })
  const container = document.createElement('div')
  const root = createRoot(container)
  const waiting = [{ projectId: 'p1', orgId: 'o1', taskId: 'task-1', name: 'Ship changes', reason: 'Ready for your review', since: 1, action: 'open' }]
  const rulesToReview = [
    { projectId: 'p1', id: 'r1', rule: 'Stay within allowed files.', since: 1, tasks: ['TASK-636', 'TASK-651'] },
    { projectId: 'p2', id: 'r2', rule: 'Record the check results.', since: 2, tasks: ['VIDEO-2'] },
  ]
  const onOpenInbox = vi.fn()
  try {
    act(() => root.render(<HomeDataPanel projects={[]} waiting={waiting} rulesToReview={rulesToReview} approvalCount={0} onOpenInbox={onOpenInbox} now={3}
      onOpenItem={vi.fn()} onOpenProject={vi.fn()} />))
    const needs = container.querySelector('section[aria-label="Project alerts"]')
    expect(needs.querySelectorAll('.home-attention > li')).toHaveLength(2)
    expect(needs.querySelector('summary').textContent).toBe('Rules to review (2)')
    expect(needs.textContent).toContain('TASK-636, TASK-651')
    expect(container.querySelector('.home-headlines dd b').textContent).toBe('0')
    act(() => container.querySelector('.home-headlines button').click())
    expect(onOpenInbox).toHaveBeenCalledOnce()
    const [accept, , , reject] = needs.querySelectorAll('.home-rules button')
    await act(async () => accept.click())
    await act(async () => reject.click())
    expect(coordination.act).toHaveBeenCalledExactlyOnceWith('p1', 'r1')
    expect(coordination.done).toHaveBeenCalledExactlyOnceWith('p2', 'r2')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
