// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { SelfRepairCard } from '../src/renderer/src/home/SelfRepair'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root
let host
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
})

const now = new Date(2026, 10, 18, 15).getTime()
const at = now - 60_000
const facts = (nodeId, repairs) => ({ nodeId, nodeName: nodeId, from: now - 7 * 86_400_000, to: now, projects: [{ id: 'p', name: 'Runtime', review: 'reviewer' }], agents: [], steps: [], reviews: [], tasks: [], repairs })
const line = (event, taskId, patch = {}) => ({ at, event, taskId, taskCode: taskId.toUpperCase(), projectId: 'p', ...patch })

function render(element) {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(element))
  act(() => { host.querySelector('button[aria-haspopup="dialog"]')?.click() })
  return host
}

it('shows what the app repaired alone, handed to the person and was moved by hand, from every computer that answered', () => {
  // Twelve repairs, split over two computers.
  const repaired = Array.from({ length: 12 }, (_, index) => line('repair.retried', `task-${index}`, { reason: 'the review was cancelled', stuckMs: 20 * 60_000 }))
  const handed = Array.from({ length: 5 }, (_, index) => line('repair.asked', `ask-${index}`, { reason: 'checks failed' }))
  // A question asked again for the same task and reason counts once.
  handed.push(line('repair.asked', 'ask-0', { reason: 'checks failed', at: at + 1 }))
  const byHand = [line('task.sent_back', 'hand-1', { by: 'person:window' }), line('task.stopped', 'hand-2', { by: 'computer:n2/coordinator:Claude' }), line('review.asked_again', 'hand-3', { by: 'person:Phone' }), line('task.sent_back', 'hand-4', { by: 'reviewer' })]
  const page = render(<SelfRepairCard facts={[facts('here', [...repaired.slice(0, 6), ...handed]), facts('there', [...repaired.slice(6), ...byHand])]} missing={['Studio']} onRefresh={() => {}} now={now} />)
  expect(page.textContent).toContain('Today: 12 repaired alone, 5 handed to you, 3 moved by hand (60%)')
  expect(page.textContent).toContain('7 days: 12 repaired alone, 5 handed to you, 3 moved by hand (60%)')
  expect(page.textContent).toContain('Typically stuck 20 min')
  expect(page.textContent).toContain('checks failed: ASK-0, ASK-1, ASK-2, ASK-3, ASK-4')
  expect(page.querySelectorAll('.self-repair-bars i')).toHaveLength(7)
  expect(page.textContent).toContain('Without Studio: it did not answer.')
})

it('shows nothing when there is nothing to count and every computer answered', () => {
  const page = render(<SelfRepairCard facts={[facts('here', [])]} missing={[]} onRefresh={() => {}} now={now} />)
  expect(page.textContent).toBe('')
})


it('counts successive command-denial moves and the handoff to the person', () => {
  const first = line('repair.build_commands_moved', 'build', { runId: 'one' })
  const second = line('repair.build_commands_moved', 'build', { runId: 'two' })
  const handed = line('repair.build_commands_asked', 'build', { runId: 'three' })
  const page = render(<SelfRepairCard facts={[facts('here', [first, first, second, handed])]} missing={[]} now={now} />)
  expect(page.textContent).toContain('Today: 2 repaired alone, 1 handed to you, 0 moved by hand (67%)')
})

it('shows seven-day size counts only for projects with measurements', () => {
  const own = facts('here', [
    line('size.measured', 'task-1', { at: at - 86_400_000, over: false }),
    line('size.measured', 'task-2', { over: true }),
    line('repair.size_split', 'task-2'),
    line('repair.asked', 'task-3', { reason: 'change size before review' }),
    line('repair.size_split', 'task-4', { projectId: 'q' }),
    line('size.measured', 'task-5', { projectId: 'r' }),
  ])
  own.projects.push({ id: 'q', name: 'Other' }, { id: 'r', name: 'Measured only' })
  const page = render(<SelfRepairCard facts={[own]} missing={[]} onRefresh={() => {}} now={now} />)
  const [runtime, other, measuredOnly] = page.querySelectorAll('.self-repair-project')
  expect(runtime.textContent).toContain('Size: 2 changes measured, 1 over your limits, 1 split by Sparky, 1 handed to you')
  expect(other.textContent).toContain('Other')
  expect(other.textContent).not.toContain('Size:')
  expect(measuredOnly.textContent).toContain('Size: 1 change measured, 0 over your limits, 0 split by Sparky, 0 handed to you')
})
