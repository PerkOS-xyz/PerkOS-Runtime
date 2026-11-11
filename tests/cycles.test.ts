import { expect, it } from 'vitest'
import { cycleTasks, pastCycleLine } from '../src/shared/cycles'
import { waitingFor, waitingLabel } from '../src/shared/tasks'
import type { Project, Task } from '../src/shared/contract'
import { projectBrief } from '../src/main/core/project-chat'

it('filters the board and its counts while preserving codes across cycles', () => {
  const project: Project = { id: 'p', orgId: 'o', name: 'Project', goal: '', createdAt: 0, updatedAt: 0, currentCycleId: 'p:cycle:2' }
  const old: Task = { id: 'old', projectId: 'p', name: 'Old task', code: 'P-1', cycleId: 'p:cycle:1', status: 'Done', prompt: '', priority: 'Medium', createdAt: 0, updatedAt: 0 }
  const tasks: Task[] = [old, { ...old, id: 'new', name: 'Current task', code: 'P-2', cycleId: 'p:cycle:2', status: 'Backlog', parents: ['old'] }]
  expect(cycleTasks(project, tasks).map(t => t.id)).toEqual(['new'])
  expect(cycleTasks(project, tasks).filter(t => t.status === 'Done')).toHaveLength(0)
  expect(cycleTasks(project, tasks, 'p:cycle:1')).toEqual([old])
  expect(pastCycleLine(project, tasks)).toBe('Past cycles finished 1 tasks.')
  expect(waitingFor(tasks).get('new')).toEqual([])
  const reopened = [{ ...old, status: 'Review' as const }, tasks[1]!]
  expect(waitingLabel(waitingFor(reopened).get('new')!)).toBe('Waiting: P-1 (Review)')
  const brief = projectBrief({ project, business: 'Business', tasks, team: [], sparky: { name: 'Sparky' } as never })
  expect(brief).toContain('Current task')
  expect(brief).not.toContain('Old task')
  expect(brief).toContain('Past cycles finished 1 tasks.')
})
