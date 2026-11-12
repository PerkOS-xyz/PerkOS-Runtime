import { expect, it } from 'vitest'
import { ASKED, groupNotices, noticeParts, noticeSummary, plainNote, repairLine, settledBy } from '../src/shared/sparky-notes'

const title = { code: 'TASK-69', name: 'Let the project title win over header buttons' }

it('cuts an old reviewer escalation into a headline and the folded note', () => {
  const note = '## Review\n### What the diff does (matches task requirements)\n| Requirement | Present? |\n|---|---|\n| Title gets 14ch minimum | ✓ |\n**Critical gap:** screenshots are absent from the proof. '.repeat(2)
  const parts = noticeParts({ taskId: 't', text: `${title.name} stopped after 3 reviewer rounds: ${note}` }, title)
  expect(parts.kind).toBe('rounds')
  expect(parts.headline).toBe('Stopped after 3 reviewer rounds')
  expect(parts.detail?.startsWith('## Review')).toBe(true)
})

it('lifts a short notice into the headline instead of "needs you"', () => {
  const task = { code: 'TASK-65', name: 'Keep the Sparky needs you box from hiding the board' }
  const parts = noticeParts({ taskId: 't', text: 'Needs you', detail: 'Waiting for you: GitHub could not read pull request: Gh: HTTP 503' }, task)
  expect(parts).toEqual({ kind: 'attention', headline: 'GitHub could not read pull request: Gh: HTTP 503' })
})

it('drops the repeated "needs you: Waiting for you:" of old messages', () => {
  const task = { code: 'TASK-65', name: 'Keep the Sparky needs you box from hiding the board' }
  expect(noticeParts({ taskId: 't', text: `${task.code} ${task.name} needs you: Waiting for you: GitHub could not read pull request: Gh: HTTP 503` }, task).headline).toBe('GitHub could not read pull request: Gh: HTTP 503')
})

it('keeps a headline and detail that Sparky sent apart, and knows waits and computers', () => {
  expect(noticeParts({ taskId: 't', text: 'Waits for TASK-55 Make local reviewers return a verdict, stuck in Review for 2 hours', detail: 'Waiting for you: diff too large for the reviewer\n\nDrop the wait so it can start?', action: { kind: 'drop-wait', label: 'Drop the wait', parentId: 'p' } }, { code: 'TASK-56', name: 'Send a diff' }))
    .toMatchObject({ kind: 'wait', headline: 'Waits for TASK-55 Make local reviewers return a verdict, stuck in Review for 2 hours', detail: expect.stringContaining('Drop the wait') })
  expect(noticeParts({ text: "zkNexus's Mac mini found no reviewer it could reach 20 times in the last hour, so its tasks wait in Review." }).kind).toBe('computer')
})

it('reads reviewer markdown as plain lines', () => {
  expect(plainNote('## Review\n| Requirement | Present? |\n|---|:---:|\n| `field-sizing` | ✓ |\n**Typecheck** passed.\n\n\n\nDone.')).toBe('Review\nRequirement · Present?\nfield-sizing · ✓\nTypecheck passed.\n\nDone.')
})

it('settles a question once its cause ended, and leaves the ones that still need the person', () => {
  const tasks = [
    { id: 'done', code: 'TASK-1', name: 'Shipped', status: 'Done' as const },
    { id: 'review', code: 'TASK-2', name: 'Stuck', status: 'Review' as const },
    { id: 'child', code: 'TASK-3', name: 'Child', status: 'Backlog' as const, parents: ['done', 'review', 'gone'] },
    { id: 'back', code: 'TASK-4', name: 'Sent back', status: 'Backlog' as const },
  ]
  const find = (id: string) => tasks.find(task => task.id === id)
  const ask = (taskId: string | undefined, more: object = {}) => settledBy({ kind: 'question', to: 'person', text: 'Needs you', ...(taskId === undefined ? {} : { taskId }), ...more }, find)
  const wait = (parentId: string) => ({ action: { kind: 'drop-wait' as const, label: 'Drop the wait', parentId } })

  expect(ask('done')).toBe('TASK-1 is done.')
  expect(ask('deleted')).toBe('The task was deleted.')
  // A wait ends when the parent is done, deleted, out of Review, or no longer a parent.
  expect(ask('child', wait('done'))).toBe('TASK-1 is done, so TASK-3 can start.')
  expect(ask('child', wait('gone'))).toBe('The task it waited for was deleted.')
  expect(ask('child', wait('back'))).toBe('TASK-3 no longer waits for it.')
  expect(ask('child', wait('review'))).toBeUndefined()
  // A question asked in Review ends when the task leaves it; old messages are known by their kind.
  expect(ask('back', { review: true })).toBe('TASK-4 left Review.')
  expect(ask('back', { action: { kind: 'review-again', label: 'Review it again' } })).toBe('TASK-4 left Review.')
  expect(ask('back', { text: 'Stopped after 3 reviewer rounds' })).toBe('TASK-4 left Review.')
  expect(ask('review', { review: true })).toBeUndefined()
  // Still the person's: a plain question, a settled one, and one about a computer.
  expect(ask('back')).toBeUndefined()
  expect(ask('done', { ok: true })).toBeUndefined()
  expect(ask(undefined)).toBeUndefined()
})

it('shows "asked you" on a card only while that question is open', () => {
  const repair = (note: string) => ({ version: 'v', count: 0, done: [], times: [], note })
  const asked = { id: 't', status: 'Backlog' as const, repair: repair(ASKED) }
  expect(repairLine(asked, [{ taskId: 't' }])).toBe(ASKED)
  expect(repairLine(asked, [{ taskId: 'other' }])).toBeUndefined()
  // What Sparky did stays on the card; a done task shows none.
  expect(repairLine({ ...asked, repair: repair('Sparky reviews it again: the reviewer timed out.') }, [])).toBe('Sparky reviews it again: the reviewer timed out.')
  expect(repairLine({ ...asked, status: 'Done' }, [{ taskId: 't' }])).toBeUndefined()
  expect(repairLine({ id: 't', status: 'Backlog' }, [])).toBeUndefined()
})

it('shows a notice that repeats itself as one row, and counts tasks and computers, not messages', () => {
  const health = (count: number, ts: number, from = 'mini') => ({ id: `h${ts}`, from, text: `zkNexus’s Mac mini found no reviewer it could reach ${count} times in the last hour, so its tasks wait in Review.`, ts })
  const notices = [
    health(20, 3), health(28, 2), health(20, 1),
    { id: 'a', from: 'studio', taskId: 't1', text: 'Stopped after 3 reviewer rounds', ts: 5 },
    { id: 'b', from: 'studio', taskId: 't1', text: 'Needs you', action: { kind: 'review-again' as const, label: 'Review it again' }, ts: 4 },
    health(22, 6, 'studio'),
  ]
  const rows = groupNotices(notices)
  // Three reports of the same trouble on one computer are one row; another computer's is its own.
  expect(rows.map(row => [row.message.id, row.all.length])).toEqual([['h3', 3], ['a', 1], ['b', 1], ['h6', 1]])
  expect(rows[0]!.all.map(each => each.id)).toEqual(['h3', 'h2', 'h1'])
  expect(noticeSummary(notices)).toBe('1 task · 2 computers')
  expect(noticeSummary(notices.slice(0, 3))).toBe('1 computer')
})

it('keeps a name that carries its own capitals as its owner wrote it', () => {
  expect(noticeParts({ text: 'zkNexus’s Mac mini found no reviewer it could reach 20 times in the last hour.' }).headline).toBe('zkNexus’s Mac mini found no reviewer it could reach 20 times in the last hour')
  expect(noticeParts({ taskId: 't', text: 'waits for the reviewer.' }).headline).toBe('Waits for the reviewer')
})

