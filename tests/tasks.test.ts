import { expect, it } from 'vitest'
import { waitingFor, waitingLabel } from '../src/shared/tasks'

const task = { id: 'console', name: 'Update the console', status: 'Backlog' } as const
const wait = { projectId: 'api', taskId: 'route', label: 'PerkOS API TASK-3', status: 'In progress' } as const

it('blocks on unfinished outside tasks and displays their labels once', () => {
  const blockers = waitingFor([{ ...task, outsideWaits: [wait] }]).get(task.id)!
  expect(blockers).toEqual([{
    id: 'outside:api:route', name: wait.label, code: wait.label, status: 'In progress',
  }])
  expect(waitingLabel(blockers)).toBe('Waiting: PerkOS API TASK-3 (In progress)')
})

it('releases a task when all its outside waits are Done', () => {
  expect(waitingFor([{ ...task, outsideWaits: [{ ...wait, status: 'Done' }] }]).get(task.id)).toEqual([])
})

it('lists local blockers alongside outside waits whose status is unknown', () => {
  const parent = { id: 'parent', name: 'Local parent', code: 'TASK-1', status: 'Review' } as const
  const blockers = waitingFor([
    parent,
    { ...task, parents: [parent.id], outsideWaits: [{ ...wait, status: 'unknown' }] },
  ]).get(task.id)!
  expect(waitingLabel(blockers)).toBe('Waiting: TASK-1 (Review), PerkOS API TASK-3 (Backlog)')
})
