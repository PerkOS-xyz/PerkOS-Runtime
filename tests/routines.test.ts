import { expect, it } from 'vitest'
import type { Routine } from '../src/shared/contract'
import { nextRun, readRoutine } from '../src/shared/routines'
import { FOLDER_DELIVERY_FILES } from '../src/shared/folder-delivery'

const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime()
const routine: Routine = {
  projectId: 'p', id: 'r', name: 'Check status', prompt: 'Read the report', agentId: 'a',
  ownerNode: 'n', enabled: true, createdAt: local(16, 8), every: { kind: 'hours', hours: 2 },
}

it('reads valid schedules and rejects invalid records', () => {
  expect(readRoutine('p', 'r', { ...routine })).toEqual(routine)
  const daily = { ...routine, every: { kind: 'daily', hour: 0, minute: 59 } }
  expect(readRoutine('p', 'r', daily)).toEqual(daily)
  for (const fields of [
    { name: '' }, { name: 'a'.repeat(121) }, { name: 'a\nb' }, { prompt: ' ' }, { deleted: true },
    ...[0, 169, 1.5, '2'].map(hours => ({ every: { kind: 'hours', hours } })),
    ...[[-1, 0], [24, 0], [0, -1], [0, 60]].map(([hour, minute]) => ({ every: { kind: 'daily', hour, minute } })),
  ]) expect(readRoutine('p', 'r', { ...routine, ...fields })).toBeUndefined()
})

it('reads declared relative deliveries without broadening or silently dropping them', () => {
  const files = ['report.md', 'metrics/Monthly report.csv']
  expect(readRoutine('p', 'r', { ...routine, files })).toEqual({ ...routine, files })
  expect(readRoutine('p', 'r', { ...routine, files: [] })).toEqual({ ...routine, files: [] })
  const invalid = [
    null, 'report.md', [123], ['/absolute.md'], ['../outside.md'], ['sub/../outside.md'],
    ['C:\\results.md'], ['reports//last.md'], ['report.md', 'report.md'], ['notes/.env.local'], ['.git/config'],
    Array.from({ length: FOLDER_DELIVERY_FILES + 1 }, (_, index) => `report-${index}.md`),
  ]
  for (const files of invalid) expect(readRoutine('p', 'r', { ...routine, files })).toBeUndefined()
})

it('counts elapsed hours from creation or the last run', () => {
  expect(nextRun(routine, local(16, 12))).toBe(routine.createdAt + 7_200_000)
  expect(nextRun({ ...routine, lastRunAt: local(16, 12) }, local(16, 13))).toBe(local(16, 14))
})

it('finds the first local daily time after creation or the last run', () => {
  const daily: Routine = { ...routine, every: { kind: 'daily', hour: 9, minute: 30 } }
  expect(nextRun(daily, local(16, 10))).toBe(local(16, 9, 30))
  expect(nextRun({ ...daily, lastRunAt: local(16, 9, 30) }, local(16, 10))).toBe(local(17, 9, 30))
})
