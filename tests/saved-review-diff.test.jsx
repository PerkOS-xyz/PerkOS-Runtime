// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ReviewCriterionEvidence } from '../src/renderer/src/work/ReviewCriterionEvidence'
import { REVIEW_CRITERION_DIFF } from '../src/shared/review-criterion-evidence'

const path = 'src/checkout.ts'
const oldPatch = 'diff --git a/src/checkout.ts b/src/checkout.ts\n--- a/src/checkout.ts\n+++ b/src/checkout.ts\n@@ -1 +1 @@\n-oldTotal\n+<span id="inert-review-line">calculatedTotal</span>\n'
const newPatch = 'diff --git a/src/checkout.ts b/src/checkout.ts\n--- a/src/checkout.ts\n+++ b/src/checkout.ts\n@@ -1 +1 @@\n-oldTotal\n+roundedTotal\n'
const older = { runId: 'earlier-run', revision: 'earlier-review', attempt: 1 }
const newer = { runId: 'current-run', revision: 'current-review', attempt: 2 }
const olderLabel = 'Render the first total'
const newerLabel = 'Round the revised total'
const legacyLabel = 'Older saved label'
const hash = text => createHash('sha256').update(text).digest('hex')
const link = (criterion, sha256, computer, patch) => ({
  criterion, criterionHash: hash(criterion), line: 1, label: 'Diff · ' + path, artifact: { kind: 'diff', path, sha256 },
  ...(computer === undefined ? {} : { savedDiff: { computer, sha256: hash(patch), size: Buffer.byteLength(patch) } }),
})
const olderLink = link(olderLabel, 'a'.repeat(64), 'previous-owner', oldPatch)
const newerLink = link(newerLabel, 'b'.repeat(64), 'current-owner', newPatch)
const task = {
  id: 'review-task', projectId: 'review-project', acceptance: newerLabel,
  attempt: { runId: newer.runId, runNumber: newer.attempt },
  reviewCriterionEvidence: [
    { ...older, links: [olderLink, link(legacyLabel, 'c'.repeat(64))] },
    { ...newer, links: [newerLink] },
  ],
}
const exactRef = (attempt, evidence) => ({
  runId: attempt.runId, revision: attempt.revision, line: evidence.line, criterionHash: evidence.criterionHash,
  path, sha256: evidence.artifact.sha256, contentSha256: evidence.savedDiff.sha256, size: evidence.savedDiff.size,
})

let host, root, read, call, listeners
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  listeners = new Set()
  read = vi.fn()
  call = vi.fn()
  vi.stubGlobal('perkos', {
    tasks: { reviewCriterionDiff: read },
    nodes: { call },
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  expect(listeners.size).toBe(0)
  host.remove()
  vi.unstubAllGlobals()
})

const render = (item = task, { linked = false, device = false } = {}) => act(async () => {
  root.render(<OnDevice.Provider value={device}>
    <ReviewCriterionEvidence task={item} editable={false} linkedNode={linked ? 'board-peer' : undefined} />
  </OnDevice.Provider>)
})
const row = label => [...host.querySelectorAll('li')].find(item => item.textContent.includes(label))
const click = row => act(async () => row.querySelector('button').click())
const reset = nodeId => act(async () => {
  for (const listener of listeners) listener({ type: 'node/reset', nodeId, sharingChanged: true })
})

it('opens each exact linked delivery from its recorded computer and renders the retained patch as plain text', async () => {
  await render(task, { linked: true })
  const original = row(olderLabel)
  const replacement = row(newerLabel)
  expect(original.textContent).toContain('Attempt 1')
  expect(replacement.textContent).toContain('Attempt 2')
  const legacy = row(legacyLabel)
  expect(legacy.textContent).toContain('This saved diff is unavailable.')
  expect(legacy.querySelector('button')).toBeNull()
  const oldButton = original.querySelector('button')
  oldButton.focus()
  call.mockResolvedValueOnce(oldPatch)
  await click(original)
  expect(call).toHaveBeenLastCalledWith('previous-owner', REVIEW_CRITERION_DIFF, [task.id, task.projectId, exactRef(older, olderLink)])
  expect(read).not.toHaveBeenCalled()
  expect(original.querySelector('pre')?.textContent).toBe(oldPatch)
  expect(original.querySelector('#inert-review-line')).toBeNull()
  expect(original.querySelector('pre')?.getAttribute('tabindex')).toBe('0')
  expect(document.activeElement).toBe(oldButton)
  expect(oldButton.getAttribute('aria-expanded')).toBe('true')
  expect(replacement.querySelector('pre')).toBeNull()

  call.mockResolvedValueOnce(newPatch)
  await click(replacement)
  expect(call).toHaveBeenLastCalledWith('current-owner', REVIEW_CRITERION_DIFF, [task.id, task.projectId, exactRef(newer, newerLink)])
  expect(replacement.querySelector('pre')?.textContent).toBe(newPatch)
  await click(original)
  expect(original.querySelector('pre')).toBeNull()
  expect(replacement.querySelector('pre')?.textContent).toBe(newPatch)
})

it('discards both a loaded diff and a late read when their recorded computer is revoked', async () => {
  await render(task, { linked: true })
  const original = row(olderLabel)
  call.mockResolvedValueOnce(oldPatch)
  await click(original)
  expect(original.querySelector('pre')?.textContent).toBe(oldPatch)
  await reset('unrelated-computer')
  expect(original.querySelector('pre')?.textContent).toBe(oldPatch)
  await reset('previous-owner')
  expect(original.querySelector('pre')).toBeNull()
  expect(original.querySelector('[role="alert"]').textContent).toBe('This saved diff is unavailable.')

  let finish
  call.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const replacement = row(newerLabel)
  await click(replacement)
  expect(replacement.querySelector('[role="status"]').textContent).toBe('Opening saved diff…')
  await reset('current-owner')
  await act(async () => finish(newPatch))
  expect(replacement.querySelector('pre')).toBeNull()
  expect(replacement.querySelector('[role="alert"]').textContent).toBe('This saved diff is unavailable.')
})

it('uses the local desktop API and discards results from a prior project', async () => {
  await render()
  let finish
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await click(row(olderLabel))
  expect(read).toHaveBeenLastCalledWith(task.id, task.projectId, exactRef(older, olderLink))

  const other = { ...task, projectId: 'next-project' }
  await render(other)
  await act(async () => finish(oldPatch))
  expect(row(olderLabel).querySelector('pre')).toBeNull()
  expect(row(olderLabel).querySelector('button').textContent).toBe('Open saved diff')
  read.mockRejectedValueOnce(new Error('Unavailable upstream'))
  await click(row(olderLabel))
  expect(read).toHaveBeenLastCalledWith(task.id, other.projectId, exactRef(older, olderLink))
  expect(row(olderLabel).querySelector('[role="alert"]').textContent).toBe('This saved diff is unavailable.')
  expect(call).not.toHaveBeenCalled()
})

it('offers no saved diff read controls to a paired device', async () => {
  await render(task, { device: true })
  expect(host.textContent).not.toContain('Open saved diff')
  expect(host.querySelector('pre')).toBeNull()
  expect(call).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})
