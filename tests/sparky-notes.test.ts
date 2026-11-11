import { expect, it } from 'vitest'
import { noticeParts, plainNote } from '../src/shared/sparky-notes'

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
