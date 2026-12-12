// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectSettings, reviewMergeSummary } from '../src/renderer/src/work/ProjectSettings'
import { OnDevice } from '../src/renderer/src/remote/device'
import { CloseCycleConfirm } from '../src/renderer/src/work/CloseCycleConfirm'
import { KernelProject } from '../src/renderer/src/work/KernelProject'

let root, container, api, close
const project = { id: 'p', key: 'TASK', folder: '/work', review: 'person', mergeSensitivePaths: ['a/**', 'b/**', 'c/**', 'd/**', 'e/**'], mergeMaxLines: 600 }
const crews = [{ nodeId: 'mac', short: 'Mac Studio · fba0101', agents: [{ id: 'codex', name: 'Codex', role: 'developer' }] }]
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  root = createRoot(container)
  close = vi.fn()
  api = Object.fromEntries(['setRebalanceWaiting', 'setAccess', 'setSelfRepair', 'setLearnAlone', 'setReview', 'setMerger', 'setRouter', 'setMergeAfterApproval', 'setMergePolicy', 'setAllowed', 'update', 'clearFolder', 'pickFolder', 'setFolderPath', 'setReviewLimit', 'setReviewRoundLimit'].map(name => [name, vi.fn().mockResolvedValue(project)]))
  window.perkos = { projects: api, folders: { info: vi.fn().mockResolvedValue({ picker: true }) } }
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
})
afterEach(() => { act(() => root.unmount()) })
async function render(props = {}) { await act(async () => root.render(<ProjectSettings project={project} crews={crews} readOnly={false} onCloseCycle={close} {...props} />)) }
function field(label) { const element = [...container.querySelectorAll('label')].find(item => item.textContent === label); return container.querySelector(`[id="${element.htmlFor}"]`) }
async function change(element, value, blur = false) {
  await act(async () => {
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    if (blur) element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
}
function buttons(text) { return [...container.querySelectorAll('button')].filter(button => button.textContent === text) }
async function click(text, index = 0) { await act(async () => buttons(text)[index].click()) }
function expectNoWrites() { for (const mock of Object.values(api)) expect(mock).not.toHaveBeenCalled() }

it('starts and follows Kernel runs through the project Workspace panel', async () => {
  const started = { taskId: 'task-1', taskRevision: 2, state: 'committed', runId: 'kernel-run' }
  const view = vi.fn().mockResolvedValue({ available: true, admissions: [], runs: [] })
  const start = vi.fn(async () => {
    view.mockResolvedValue({ available: true, admissions: [started], runs: [{ runId: 'kernel-run', state: 'queued' }] })
    return started
  })
  const follow = vi.fn().mockResolvedValue(undefined)
  window.perkos.kernelExecution = { view, start, follow }
  await render()
  await change(field('Existing Kernel task ID'), 'task-1')
  await change(field('Task revision'), '2')
  await click('Start in Kernel')
  expect(start).toHaveBeenCalledExactlyOnceWith('p', 'task-1', 2)
  expect(container.querySelector('[aria-label="Tracked Kernel runs"]').textContent).toContain('kernel-run · queued')
  await change(field('Kernel run ID'), 'from-other-client')
  await click('Follow run')
  expect(follow).toHaveBeenCalledExactlyOnceWith('p', 'from-other-client')
})

it('refreshes the active Kernel project and ignores older reads and events after leaving it', async () => {
  const initial = Promise.withResolvers()
  const delayFromOldProject = Promise.withResolvers()
  const nextProject = Promise.withResolvers()
  const result = (runId, attemptId, state) => ({ available: true, admissions: [], runs: [{ runId, attemptId, state }] })
  const view = vi.fn()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce(result('run-p', 'attempt-p', 'running'))
    .mockReturnValueOnce(delayFromOldProject.promise)
    .mockReturnValueOnce(nextProject.promise)
  const listeners = new Set()
  window.perkos.kernelExecution = { view }
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const notify = async projectId => {
    await act(async () => {
      for (const listener of listeners) listener({ type: 'kernel-execution/view-changed', projectId })
    })
  }

  await act(async () => root.render(<KernelProject projectId="p" />))
  await notify('other')
  expect(view).toHaveBeenCalledExactlyOnceWith('p')
  await notify('p')
  expect(container.textContent).toContain('run-p · running · Attempt attempt-p')
  await act(async () => initial.resolve(result('run-p', 'older-attempt', 'queued')))
  expect(container.textContent).not.toContain('older-attempt')

  await notify('p')
  await act(async () => root.render(<KernelProject projectId="q" />))
  expect(container.textContent).not.toContain('run-p')
  await notify('p')
  expect(view.mock.calls).toEqual([['p'], ['p'], ['p'], ['q']])
  await act(async () => nextProject.resolve(result('run-q', 'attempt-q', 'succeeded')))
  await act(async () => delayFromOldProject.resolve(result('run-p', 'attempt-p', 'succeeded')))
  expect(container.textContent).toContain('run-q · succeeded · Attempt attempt-q')
  expect(container.textContent).not.toContain('run-p')

  await act(async () => root.render(null))
  expect(listeners.size).toBe(0)
  await notify('q')
  expect(view).toHaveBeenCalledTimes(4)
})

it('marks interrupted Kernel states as historical and restores the same run after replay', async () => {
  const runs = [
    { runId: 'expired', attemptId: 'attempt-expired', state: 'running', problem: 'cursor' },
    { runId: 'denied', state: 'queued', problem: 'access' },
    { runId: 'offline', state: 'running', problem: 'connection' },
    { runId: 'unseen', problem: 'connection' },
  ]
  const view = vi.fn(async () => ({ available: true, admissions: [], runs }))
  const follow = vi.fn(async () => { runs[0] = { runId: 'expired', attemptId: 'attempt-expired', state: 'succeeded' } })
  window.perkos.kernelExecution = { view, follow }
  await render()

  const rows = () => [...container.querySelectorAll('[aria-label="Tracked Kernel runs"] li')].map(row => row.textContent)
  const [expired, denied, offline, unseen] = rows()
  expect(expired).toContain('expired · Last confirmed state running · Attempt attempt-expired · Event cursor requires reconciliation')
  expect(denied).toContain('denied · Last confirmed state queued · Access refused')
  expect(offline).toContain('offline · Last confirmed state running · Reconnecting')
  expect(unseen).toContain('unseen · Waiting for Kernel history · Reconnecting')
  expect(unseen).not.toContain('Last confirmed state')

  await click('Replay Kernel history')
  expect(follow).toHaveBeenCalledExactlyOnceWith('p', 'expired', true)
  expect(rows()[0]).toEqual('expired · succeeded · Attempt attempt-expired')
  expect(buttons('Replay Kernel history')).toHaveLength(0)
})

it('recovers a retry receipt for the exact failed Kernel run after reopening Workspace', async ({ onTestFinished }) => {
  document.body.append(container)
  onTestFinished(() => container.remove())
  const runs = [
    { runId: 'original', taskId: 'task-1', state: 'failed' },
    { runId: 'interrupted', state: 'interrupted' },
    { runId: 'stale', state: 'failed', problem: 'connection' },
    { runId: 'active', state: 'reconciling' },
  ]
  const pending = { taskId: 'task-1', taskRevision: 3, retryOfRunId: 'original', state: 'pending' }
  const settled = { ...pending, state: 'committed', runId: 'new-run' }
  const view = vi.fn().mockResolvedValue({ available: true, admissions: [], runs })
  const retry = vi.fn().mockImplementationOnce(async () => {
    view.mockResolvedValue({ available: true, admissions: [pending], runs })
    return pending
  }).mockImplementationOnce(async () => {
    view.mockResolvedValue({ available: true, admissions: [settled], runs: [...runs, { runId: 'new-run', state: 'queued' }] })
    return settled
  })
  const retryDetails = vi.fn().mockResolvedValue(null)
  window.perkos.kernelExecution = { view, retry, retryDetails }
  await render()
  expect(buttons('Retry run')).toHaveLength(2)
  await click('Retry run')
  expect(retryDetails).toHaveBeenCalledExactlyOnceWith('p', 'original')
  expect(retry).not.toHaveBeenCalled()
  expect(field('Retry task ID').value).toBe('task-1')
  expect(field('Retry task ID').readOnly).toBe(true)
  expect(buttons('Start retry')[0].disabled).toBe(true)
  await change(field('Current task revision'), '3')
  expect(buttons('Start retry')[0].disabled).toBe(false)
  await click('Start retry')
  expect(retry).toHaveBeenCalledExactlyOnceWith('p', 'original', 'task-1', 3)
  expect(buttons('Retry run')).toHaveLength(1)
  expect(container.querySelector('[aria-label="Pending Kernel admissions"]').textContent)
    .toContain('task-1 · Revision 3 · Receipt pending · Retry of original')

  await act(async () => root.render(null))
  await render()
  expect(container.querySelector('[aria-label="Retry Kernel run"]')).toBeNull()
  await click('Recover retry receipt')
  expect(retry.mock.calls).toEqual([['p', 'original', 'task-1', 3], ['p', 'original', 'task-1', 3]])
  expect(buttons('Recover retry receipt')).toHaveLength(0)
  expect(buttons('Retry run')).toHaveLength(1)
  expect(container.textContent).toContain('original · failed · Retried as new-run')
  expect(container.textContent).toContain('new-run · queued · Retry of original')

  await click('Retry run')
  expect(retryDetails).toHaveBeenLastCalledWith('p', 'interrupted')
  expect(field('Retry task ID').value).toBe('')
  expect(field('Retry task ID').readOnly).toBe(false)
  expect(buttons('Start retry')[0].disabled).toBe(true)
})

it('uses the task revision confirmed by Kernel before offering to start a retry', async ({ onTestFinished }) => {
  document.body.append(container)
  onTestFinished(() => container.remove())
  const view = vi.fn().mockResolvedValue({ available: true, admissions: [], runs: [{ runId: 'failed', state: 'failed' }] })
  const retryDetails = vi.fn().mockRejectedValueOnce(new Error('Access to this run was refused.'))
    .mockResolvedValueOnce({ taskId: 'current-task', taskRevision: 7 })
  const retry = vi.fn().mockResolvedValue({ state: 'rejected' })
  window.perkos.kernelExecution = { view, retry, retryDetails }
  await render()
  await click('Retry run')
  expect(container.querySelector('[role="status"]').textContent).toBe('Access to this run was refused.')
  expect(buttons('Start retry')).toHaveLength(0)
  await click('Retry run')
  expect(retry).not.toHaveBeenCalled()
  expect(field('Retry task ID').value).toBe('current-task')
  expect(field('Retry task ID').readOnly).toBe(true)
  expect(field('Current task revision').value).toBe('7')
  expect(field('Current task revision').readOnly).toBe(true)
  await click('Start retry')
  expect(retry).toHaveBeenCalledExactlyOnceWith('p', 'failed', 'current-task', 7)
  expect(buttons('Retry run')).toHaveLength(1)
})

it('records a Cloud transfer intent from Workspace and displays the recovered local receipt', async () => {
  const metadata = { intent: 'transfer-project', source: { organizationId: 'local', projectId: 'p' },
    scope: { organizationId: 'cloud', projectId: 'destination' }, authority: { authorityId: 'cloud-authority', authorityEpoch: 1 } }
  const view = vi.fn().mockResolvedValue({ available: true, cloudTransferPreview: true, admissions: [], runs: [] })
  const preview = { metadata, account: { wallet: 'synthetic-wallet', chain: 'solana' }, projectName: 'Support', key: 'intent-key', revision: 'current' }
  const receipt = { intentKey: preview.key, state: 'recorded-locally', recordedAt: '2026-12-10T12:00:00.000Z' }
  const previewCloudTransfer = vi.fn().mockResolvedValueOnce(preview).mockResolvedValue({ ...preview, receipt })
  const confirmCloudTransferPreview = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(receipt)
  window.perkos.kernelExecution = { view, previewCloudTransfer, confirmCloudTransferPreview }
  await render()
  expect(confirmCloudTransferPreview).not.toHaveBeenCalled()
  await click('Preview Cloud transfer')
  expect(previewCloudTransfer).toHaveBeenCalledExactlyOnceWith('p')
  expect(JSON.parse(container.querySelector('[aria-label="Proposed Cloud transfer metadata"]').textContent)).toEqual(metadata)
  expect(container.textContent).toContain('Support · solana · synthetic-wallet')
  await click('Record transfer intent')
  expect(container.textContent).not.toContain('Transfer intent recorded locally')
  await click('Record transfer intent')
  expect(confirmCloudTransferPreview.mock.calls).toEqual([['p', 'current'], ['p', 'current']])
  expect(container.querySelector('[role="status"]').textContent).toContain('Transfer intent recorded locally')
  await click('Refresh Cloud preview')
  expect(container.querySelector('time').dateTime).toBe(receipt.recordedAt)
  expect(buttons('Record transfer intent')).toHaveLength(0)
  expect(buttons('Reserve Cloud destination')).toHaveLength(0)
})

it('reserves Cloud only from an enrolled Workspace and displays the pending import receipt', async () => {
  const view = vi.fn().mockResolvedValue({ available: true, cloudTransferPreview: true, cloudTransferReservation: true,
    admissions: [], runs: [] })
  const recordedAt = '2026-12-10T12:00:00.000Z'
  const receipt = { intentKey: 'cloud-intent', state: 'recorded-locally', recordedAt }
  const previewCloudTransfer = vi.fn().mockResolvedValue({ metadata: {}, projectName: 'Support',
    account: { chain: 'evm', wallet: 'fixture' }, key: receipt.intentKey, revision: 'current', receipt })
  const reserveCloudTransfer = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
    intentKey: receipt.intentKey, state: 'pending-import', receiptId: 'cloud-receipt', sourceReceiptId: 'source', recordedAt,
  })
  window.perkos.kernelExecution = { view, previewCloudTransfer, reserveCloudTransfer }
  await render()
  await click('Preview Cloud transfer')
  expect(reserveCloudTransfer).not.toHaveBeenCalled()
  await click('Reserve Cloud destination')
  expect(container.textContent).not.toContain('Import pending')
  await click('Reserve Cloud destination')
  expect(reserveCloudTransfer.mock.calls).toEqual([['p', 'current'], ['p', 'current']])
  expect(container.textContent).toContain('Cloud destination reserved. Import pending in the last receipt. Receipt cloud-receipt')
  expect(buttons('Reserve Cloud destination')).toHaveLength(0)
})

it('cancels the current approval from Workspace and allows a new attempt', async () => {
  const view = async () => ({ available: true, cloudTransferPreview: true, cloudTransferReservation: true, admissions: [], runs: [] })
  const receipt = { intentKey: 'cloud-intent', state: 'recorded-locally', recordedAt: '2026-12-10T12:00:00.000Z' }
  const previewCloudTransfer = vi.fn().mockResolvedValue({ metadata: {}, projectName: 'Support',
    account: { chain: 'evm', wallet: 'fixture' }, key: receipt.intentKey, revision: 'current', receipt })
  const pending = Promise.withResolvers()
  const reserveCloudTransfer = vi.fn(() => pending.promise)
  const cancelCloudTransferApproval = vi.fn().mockResolvedValue(true)
  window.perkos.kernelExecution = { view, previewCloudTransfer, reserveCloudTransfer, cancelCloudTransferApproval }
  await render()
  await click('Preview Cloud transfer')
  await click('Reserve Cloud destination')
  expect(buttons('Reserve Cloud destination')).toHaveLength(0)
  await click('Cancel approval')
  expect(cancelCloudTransferApproval).toHaveBeenCalledExactlyOnceWith('p', 'current')
  expect(container.textContent).toContain('Cloud reservation approval cancelled.')
  expect(buttons('Cancel approval')).toHaveLength(0)
  await act(async () => pending.resolve(null))
  expect(reserveCloudTransfer).toHaveBeenCalledTimes(1)
  expect(buttons('Reserve Cloud destination')[0].disabled).toBe(false)
})

it('recovers an uncertain Cloud reservation and restores the last receipt when refreshing', async () => {
  const view = async () => ({ available: true, cloudTransferPreview: true, cloudTransferReservation: true, admissions: [], runs: [] })
  const recordedAt = '2026-12-10T12:00:00.000Z'
  const receipt = { intentKey: 'cloud-intent', state: 'recorded-locally', recordedAt }
  const preview = { metadata: {}, projectName: 'Support', account: { chain: 'evm', wallet: 'fixture' },
    key: receipt.intentKey, revision: 'current', receipt }
  const confirmed = { state: 'pending-import', intentKey: receipt.intentKey, receiptId: 'cloud-receipt', sourceReceiptId: 'source', recordedAt }
  const previewCloudTransfer = vi.fn().mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, reservation: { state: 'request-started' } })
    .mockResolvedValueOnce({ ...preview, reservation: confirmed })
    .mockResolvedValue({ ...preview, reservation: { state: 'needs-recovery' } })
  const reserveCloudTransfer = vi.fn().mockRejectedValueOnce(new Error('The destination did not confirm.'))
    .mockResolvedValueOnce(confirmed)
  window.perkos.kernelExecution = { view, previewCloudTransfer, reserveCloudTransfer }
  await render()
  await click('Preview Cloud transfer')
  await click('Reserve Cloud destination')
  expect(container.textContent).toContain('The source may already be closed to new work.')
  expect(buttons('Reserve Cloud destination')).toHaveLength(0)
  expect(reserveCloudTransfer).toHaveBeenCalledTimes(1)
  await click('Recover Cloud reservation')
  await click('Refresh Cloud preview')
  expect(container.textContent).toContain('Import pending in the last receipt. Receipt cloud-receipt')
  expect(buttons('Recover Cloud reservation')).toHaveLength(0)
  await click('Refresh Cloud preview')
  expect(container.textContent).toContain('Restore the enrolled connection and matching reservation record')
  expect(container.textContent).not.toContain('cloud-receipt')
  expect(buttons('Reserve Cloud destination')).toHaveLength(0)
  expect(reserveCloudTransfer.mock.calls).toEqual([['p', 'current'], ['p', 'current']])
})

it('selects the exact archived task after a separate action and clears it when access changes', async () => {
  const recordedAt = '2026-12-10T12:00:00.000Z'
  const key = 'cloud-intent'
  const taskSelection = { taskId: 'archive-task', taskRevision: 1, revision: 'bound-task-version' }
  const preview = { metadata: {}, projectName: 'Support', account: { chain: 'evm', wallet: 'fixture' }, key, revision: 'preview',
    receipt: { state: 'recorded-locally', intentKey: key, recordedAt },
    reservation: { state: 'pending-import', intentKey: key, receiptId: 'cloud-receipt', sourceReceiptId: 'source-receipt', recordedAt },
    taskSelection }
  const pending = Promise.withResolvers()
  const view = async () => ({ available: true, cloudTransferPreview: true, cloudTransferReservation: true, admissions: [], runs: [] })
  const previewCloudTransfer = vi.fn().mockResolvedValue(preview)
  const selectCloudTransferTask = vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(pending.promise)
  const loadCloudTransferArchive = vi.fn()
  const cloudStagingApproval = vi.fn(async (_project, _revision, action) =>
    ({ state: action === 'open' ? 'opened' : 'verified', expiresAt: Date.now() + 60_000 }))
  const openCloudArchiveApproval = vi.fn().mockResolvedValue(true)
  const listeners = new Set()
  const stageCloudTransferArchive = vi.fn()
  const openCloudMaterializationApproval = vi.fn().mockResolvedValue(undefined)
  const materializeCloudTransferTask = vi.fn()
  const openCloudActivationApproval = vi.fn().mockResolvedValue(undefined)
  const activateCloudTransferTask = vi.fn()
  window.perkos.kernelExecution = { view, previewCloudTransfer, selectCloudTransferTask, loadCloudTransferArchive, openCloudArchiveApproval,
    cloudStagingApproval, stageCloudTransferArchive, openCloudMaterializationApproval, materializeCloudTransferTask,
    openCloudActivationApproval, activateCloudTransferTask }
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  await render()
  await click('Preview Cloud transfer')
  expect(container.textContent).toContain('Archived task archive-task · Revision 1')
  expect(selectCloudTransferTask).not.toHaveBeenCalled()
  await click('Select archived task')
  expect(selectCloudTransferTask).toHaveBeenCalledExactlyOnceWith('p', 'bound-task-version')
  expect(container.textContent).not.toContain('Task selected on this computer')
  await click('Select archived task')
  await act(async () => {
    for (const listener of listeners) listener({ type: 'account' })
  })
  await act(async () => pending.resolve({ ...taskSelection, selected: true }))
  expect(container.textContent).not.toContain('archive-task')
  expect(buttons('Select archived task')).toHaveLength(0)
  const selected = { ...preview, taskSelection: { ...taskSelection, selected: true }, archiveAvailable: true, archiveApprovalAvailable: true, stagingApprovalAvailable: true }
  previewCloudTransfer.mockResolvedValue(selected)
  await click('Preview Cloud transfer')
  expect(container.textContent).toContain('Task selected on this computer. Export requires separate approval.')
  expect(buttons('Select archived task')).toHaveLength(0)
  expect(openCloudArchiveApproval).not.toHaveBeenCalled()
  await click('Approve export in browser')
  expect(openCloudArchiveApproval).toHaveBeenCalledExactlyOnceWith('p', taskSelection.revision)
  expect(container.textContent).toContain('Finish signing in the browser, then load the approved archive.')
  expect(loadCloudTransferArchive).not.toHaveBeenCalled()
  expect(buttons('Approve staging in browser')).toHaveLength(0)
  expect(buttons('Check staging approval')).toHaveLength(1)
  loadCloudTransferArchive.mockImplementation(async () => {
    previewCloudTransfer.mockResolvedValue({ ...selected, archiveLoaded: true })
    return true
  })
  await click('Load approved archive')
  expect(loadCloudTransferArchive).toHaveBeenCalledExactlyOnceWith('p', taskSelection.revision)
  expect(container.textContent).toContain('The source confirmed the export. Staging requires separate approval.')
  await click('Approve staging in browser')
  expect(cloudStagingApproval).toHaveBeenLastCalledWith('p', taskSelection.revision, 'open')
  expect(container.textContent).toContain('return here to check')
  await click('Check staging approval')
  expect(cloudStagingApproval).toHaveBeenLastCalledWith('p', taskSelection.revision, 'check')
  expect(container.textContent).toContain('Destination staging approval verified for this task revision.')
  expect(container.textContent).not.toContain('Archive staged at the destination')
  const loaded = { ...selected, archiveLoaded: true }
  stageCloudTransferArchive.mockImplementationOnce(async () => {
    previewCloudTransfer.mockResolvedValue({ ...loaded, staging: { state: 'request-started' } })
    throw new Error('The reply was lost.')
  }).mockImplementationOnce(async () => {
    const staging = { state: 'staged', receiptId: 'kernel-receipt' }
    previewCloudTransfer.mockResolvedValue({ ...loaded, staging, materializationAvailable: true, materializationApprovalAvailable: true })
    return staging
  })
  await click('Stage approved archive')
  expect(container.textContent).toContain('Kernel has yet to confirm staging.')
  expect(container.textContent).not.toContain('Archive staged at the destination')
  await click('Recover staging receipt')
  expect(stageCloudTransferArchive).toHaveBeenLastCalledWith('p', taskSelection.revision)
  expect(container.textContent).toContain('Archive staged at the destination. Receipt kernel-receipt')
  expect(openCloudMaterializationApproval).not.toHaveBeenCalled()
  await click('Approve materialization in browser')
  expect(openCloudMaterializationApproval).toHaveBeenCalledExactlyOnceWith('p', taskSelection.revision, 'kernel-receipt')
  expect(container.textContent).toContain('Finish signing in the browser, then materialize the staged task.')
  expect(materializeCloudTransferTask).not.toHaveBeenCalled()
  materializeCloudTransferTask.mockImplementationOnce(async () => {
    previewCloudTransfer.mockResolvedValue({ ...loaded, staging: { state: 'staged', receiptId: 'kernel-receipt' },
      materializationAvailable: true, materialization: { state: 'request-started' } })
    throw new Error('Materialization reply was lost.')
  }).mockImplementationOnce(async () => {
    const materialization = { state: 'materialized', receiptId: 'import-receipt' }
    previewCloudTransfer.mockResolvedValue({ ...loaded, archiveLoaded: undefined, staging: { state: 'staged', receiptId: 'kernel-receipt' },
      materializationAvailable: true, materialization, activationAvailable: true })
    return materialization
  })
  await click('Materialize staged task')
  expect(buttons('Recover materialization receipt')).toHaveLength(1)
  await click('Recover materialization receipt')
  expect(materializeCloudTransferTask.mock.calls).toEqual(Array(2).fill(['p', taskSelection.revision, 'kernel-receipt']))
  expect(container.textContent).toContain('Task materialized at the destination. Receipt import-receipt. Activation requires separate approval.')
  expect(buttons('Materialize staged task')).toHaveLength(0)
  expect(buttons('Approve materialization in browser')).toHaveLength(0)
  expect(buttons('Activate task at destination')).toHaveLength(0)
  expect(buttons('Approve activation in browser')).toHaveLength(0)
  const canActivate = { ...loaded, staging: { state: 'staged', receiptId: 'kernel-receipt' }, activationApprovalAvailable: true,
    materializationAvailable: true, activationAvailable: true,
    materialization: { state: 'materialized', receiptId: 'import-receipt' } }
  previewCloudTransfer.mockResolvedValue(canActivate)
  loadCloudTransferArchive.mockResolvedValueOnce(true)
  await click('Load approved archive')
  await click('Approve activation in browser')
  expect(openCloudActivationApproval).toHaveBeenCalledExactlyOnceWith('p', taskSelection.revision, 'import-receipt')
  expect(container.textContent).toContain('Finish signing in the browser, then activate the task at the destination.')
  expect(activateCloudTransferTask).not.toHaveBeenCalled()
  activateCloudTransferTask.mockImplementationOnce(async () => {
    previewCloudTransfer.mockResolvedValue({ ...canActivate, activation: { state: 'request-started' } })
    throw new Error('Activation reply was lost.')
  }).mockImplementationOnce(async () => {
    const activation = { state: 'activated', receiptId: 'activation-receipt' }
    previewCloudTransfer.mockResolvedValue({ ...canActivate, activation })
    return activation
  })
  await click('Activate task at destination')
  await click('Recover activation receipt')
  expect(activateCloudTransferTask.mock.calls).toEqual(Array(2).fill(['p', taskSelection.revision, 'import-receipt']))
  expect(container.textContent).toContain('Task activated at the destination. Receipt activation-receipt.')
  expect(buttons('Approve activation in browser')).toHaveLength(0)
  expect(buttons('Activate task at destination')).toHaveLength(0)
})

it('discloses file and note access under the Full access selection', async () => {
  await render()
  const access = field('Access')
  const hint = () => container.querySelector(`[id="${access.getAttribute('aria-describedby')}"]`).textContent
  const disclosure = 'With Full access this agent can read any file of this user on this computer, your notes included.'
  expect(access.value).toBe('ask')
  expect(hint()).not.toContain(disclosure)
  await change(access, 'full')
  expect(hint()).toContain(disclosure)
  await change(access, 'ask')
  expect(hint()).not.toContain(disclosure)
  expectNoWrites()
})

it('shows project permissions before assigning a reusable local profile', async () => {
  const assignment = { seat: 'support', role: 'builder', agentId: 'worker', agentName: 'Assistant', nodeId: 'local' }
  window.perkos.desks = {
    reusableProfiles: vi.fn().mockResolvedValue([{ id: 'support', name: 'Support', profiles: [{ id: 'worker', name: 'Assistant', version: 2 }] }]),
    profilePreview: vi.fn().mockResolvedValue({
      revision: 'reviewed', seat: assignment, profile: { id: 'worker', name: 'Assistant', version: 2 },
      runtime: 'local', access: 'full', workspaceConfigured: true, allowedCommands: 2, integrations: ['ticket-read'],
    }),
    assignProfile: vi.fn().mockResolvedValue(assignment),
  }
  await render({ project: { ...project, desk: { descriptor: {} } } })
  await change(field('Access'), 'full')
  expect(buttons('Reuse an agent profile')[0].disabled).toBe(true)
  await change(field('Access'), 'ask')
  await click('Reuse an agent profile')
  await change(field('Vacant desk seat'), 'support')
  await change(field('Agent profile'), 'worker')
  expect(buttons('Assign profile')).toHaveLength(0)
  await click('Preview access')
  expect(container.querySelector('[aria-label="Project permission preview"]').textContent).toContain('Any command on this computer')
  expect(container.textContent).toContain('Integrations require their own review: ticket-read')
  expect(window.perkos.desks.assignProfile).not.toHaveBeenCalled()
  await click('Assign profile')
  expect(window.perkos.desks.assignProfile).toHaveBeenCalledExactlyOnceWith('p', 'support', 'worker', 'reviewed')
  expect(container.querySelector('[role="status"]').textContent).toBe('Assistant assigned to Support.')
})

it('defaults to cleaning up finished tasks after 24 hours and saves both settings', async () => {
  await render()
  const cleanup = field('Clean up finished tasks')
  const grace = field('Merged task grace period (hours)')
  expect(cleanup.value).toBe('on')
  expect(grace.value).toBe('24')
  await change(grace, '-1')
  await click('Save')
  expect(container.querySelector('[role="alert"]').textContent).toContain('Enter a whole number of hours')
  expectNoWrites()
  await change(grace, '48')
  await change(cleanup, 'off')
  expect(grace.disabled).toBe(true)
  await click('Save')
  expect(api.update).toHaveBeenCalledExactlyOnceWith('p', { cleanupFinishedTasks: false, cleanupGraceHours: 48 })
})

it('defaults knowledge masking to off and saves either choice for the current project', async () => {
  await render()
  await click('Workspace')
  const masking = field('Mask personal values in knowledge')
  expect(masking.value).toBe('off')
  expectNoWrites()
  await change(masking, 'on')
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { sanitizeKnowledge: true })
  await render({ project: { ...project, sanitizeKnowledge: true } })
  expect(masking.value).toBe('on')
  await change(masking, 'off')
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { sanitizeKnowledge: false })
})

it('confirms the displayed shared repository revision when using the local checkout origin', async () => {
  api.shareRepository = vi.fn().mockRejectedValueOnce(new Error('The checkout origin is not a supported GitHub address.'))
    .mockResolvedValueOnce(project)
  await render({ project: { ...project, repository: { owner: 'cafe', name: 'website', revision: 2 } } })
  const setting = field('Shared GitHub repository')
  expect(setting.textContent).toContain('cafe/website')
  await click('Use this checkout’s origin')
  expect(api.shareRepository).toHaveBeenLastCalledWith('p', 2)
  expect(setting.querySelector('[role="status"]').textContent).toContain('not a supported GitHub address')
  await click('Use this checkout’s origin')
  expect(setting.querySelector('[role="status"]').textContent).toBe('GitHub repository shared.')
})

it('exports the project audit and reports a saved file', async () => {
  let finishSave
  const saved = new Promise(resolve => { finishSave = resolve })
  api.exportAudit = vi.fn().mockReturnValue(saved)
  await render()
  await click('Export audit trail')
  expect(container.textContent).not.toContain('Audit trail saved.')
  await act(async () => { finishSave(true); await saved })
  expect(api.exportAudit).toHaveBeenCalledWith('p')
  expect(container.textContent).toContain('Audit trail saved.')
})

it('previews the exact Desk file before saving and keeps instructions excluded by default', async () => {
  const preview = { name: 'shared.desk.json', json: JSON.stringify({ id: 'shared', seats: ['Builder'] }, null, 2), sha256: 'sample-hash' }
  api.previewDeskExport = vi.fn().mockResolvedValue(preview)
  api.saveDeskExport = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await render({ project: { ...project, id: 'desk-project' } })
  await click('Audit')
  await click('Export as desk')
  expect(api.previewDeskExport).toHaveBeenCalledExactlyOnceWith('desk-project', {})
  const row = field('Export as desk').closest('.project-setting')
  expect(row.querySelector('input').checked).toBe(false)
  expect(row.querySelector('pre').textContent).toBe(preview.json)
  expect(api.saveDeskExport).not.toHaveBeenCalled()
  await click('Cancel export')
  expect(row.querySelector('pre')).toBeNull()
  expect(api.saveDeskExport).not.toHaveBeenCalled()

  await click('Export as desk')
  await act(async () => row.querySelector('input').click())
  expect(api.previewDeskExport).toHaveBeenLastCalledWith('desk-project', { includeInstructions: true })
  await click('Save Desk file')
  expect(api.saveDeskExport).toHaveBeenLastCalledWith('desk-project', { includeInstructions: true }, preview.sha256)
  expect(row.querySelector('[role="status"]')).toBeNull()
  expect(row.querySelector('pre').textContent).toBe(preview.json)
  await click('Save Desk file')
  expect(row.querySelector('[role="status"]').textContent).toBe('Desk file saved.')
  expect(row.querySelector('pre')).toBeNull()
})

it('requires refreshing the preview after the Desk changes', async () => {
  api.previewDeskExport = vi.fn().mockResolvedValue({ name: 'shared.desk.json', json: '{}', sha256: 'sample-hash' })
  api.saveDeskExport = vi.fn().mockRejectedValue(new Error('The Desk changed after preview. Refresh the preview before saving.'))
  await render()
  await click('Audit')
  await click('Export as desk')
  await click('Save Desk file')
  expect(field('Export as desk').closest('.project-setting').querySelector('[role="alert"]').textContent)
    .toBe('The Desk changed after preview. Refresh the preview before saving.')
  expect(buttons('Save Desk file')[0].disabled).toBe(true)
  await click('Refresh preview')
  expect(api.previewDeskExport).toHaveBeenCalledTimes(2)
  expect(buttons('Save Desk file')[0].disabled).toBe(false)
})

it.each([
  ['person', false, 'Agents work, you review, Codex on Mac Studio asks you to merge.'],
  ['person', true, 'Agents work, you review, Codex on Mac Studio merges on its own.'],
  ['reviewer', false, 'Agents work, the Reviewer agent reviews, Codex on Mac Studio asks you to merge.'],
  ['reviewer', true, 'Agents work, the Reviewer agent reviews, Codex on Mac Studio merges on its own.'],
])('summarizes %s review and automatic merging %s', (review, automatic, expected) => {
  expect(reviewMergeSummary(review, automatic, 'Codex on Mac Studio')).toBe(expected)
  expect(reviewMergeSummary(review, automatic)).toContain('you merge on GitHub.')
})
it('groups controls, shows every sensitive glob and removes versions from the merger', async () => {
  await render()
  expect([...container.querySelectorAll('h2')].map(item => item.textContent)).toEqual(['Audit', 'Appearance', 'Workspace', 'Review and merge', 'Routing', 'Board', 'How this cycle is going', 'Name and goal'])
  expect(field('Sensitive paths').rows).toBe(5)
  expect(field('Who merges').textContent).toContain('Codex on Mac Studio')
  expect(field('Who merges').textContent).not.toContain('fba0101')
  expect(container.querySelector('details').open).toBe(false)
})
it('sends edited settings once through their existing APIs and confirms before closing a cycle', async () => {
  await render()
  expect(buttons('Save').map(button => button.disabled)).toEqual([true, true])
  expect(buttons('Cancel')).toHaveLength(2)
  await change(field('Access'), 'full')
  await change(field('Stuck work'), 'ask')
  expect(field('Automatic rule acceptance').value).toBe('auto')
  await change(field('Automatic rule acceptance'), 'ask')
  await change(field('Review'), 'reviewer')
  await change(field('Who merges'), 'mac:codex')
  await change(field('After you approve'), 'auto')
  await change(field('Sensitive paths'), 'private/**\n.env', true)
  const maxLines = field('Maximum changed lines')
  expect(maxLines.max).toBe('5000')
  expect(maxLines.parentElement.textContent).toContain('Lines added plus removed. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.')
  await change(maxLines, '900', true)
  const maxDiff = field('Maximum diff size')
  expect(maxDiff.value).toBe('60000')
  expect(maxDiff.parentElement.textContent).toContain('In characters. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.')
  await change(maxDiff, '80000', true)
  const checkMinutes = field('Longest time for one check')
  expect([checkMinutes.value, checkMinutes.min, checkMinutes.max]).toEqual(['10', '5', '60'])
  await change(checkMinutes, '25', true)
  expect(field('Review limit').value).toBe('5')
  await change(field('Review limit'), '3', true)
  expect(field('Review round limit').value).toBe('3')
  await change(field('Review round limit'), '4', true)
  await change(field('Task code prefix'), 'work', true)
  expectNoWrites()
  expect(field('Review').closest('.project-setting').textContent).toContain('Changed')
  expect(buttons('Save').map(button => button.disabled)).toEqual([false, false])

  await click('Save', 1)
  const calls = {
    setAccess: ['p', 'full'],
    setSelfRepair: ['p', false],
    setLearnAlone: ['p', false],
    setReview: ['p', 'reviewer'],
    setMerger: ['p', { nodeId: 'mac', agentId: 'codex', name: 'Codex on Mac Studio' }],
    setMergeAfterApproval: ['p', true],
    setMergePolicy: ['p', ['private/**', '.env'], 900, 80_000, 25],
    setReviewLimit: ['p', 3],
    setReviewRoundLimit: ['p', 4],
    update: ['p', { key: 'WORK' }],
  }
  for (const [name, mock] of Object.entries(api)) {
    if (calls[name]) expect(mock).toHaveBeenCalledExactlyOnceWith(...calls[name])
    else expect(mock).not.toHaveBeenCalled()
  }
  expect(buttons('Save')[0].parentElement.querySelector('[role="status"]').textContent).toBe('Saved')
  expect(buttons('Save').map(button => button.disabled)).toEqual([true, true])
  expect(container.querySelector('.project-setting-label small')).toBeNull()
  expect(field('Task code prefix').value).toBe('WORK')
  await click('Close cycle')
  expect(close).toHaveBeenCalledOnce()
  const confirm = vi.fn()
  await act(async () => root.render(<CloseCycleConfirm number={1} onConfirm={confirm} onCancel={() => {}} />))
  expect(confirm).not.toHaveBeenCalled()
  expect(container.querySelector('dialog').open).toBe(true)
  await click('Close cycle')
  expect(confirm).toHaveBeenCalledOnce()
})
it('stages command edits and folder selection, then saves the folder path', async () => {
  api.pickFolder.mockResolvedValue('/new')
  api.setFolderPath.mockResolvedValue('/new')
  await render()
  await click('+ Allow a command')
  await change(container.querySelector('input[aria-label="Command to allow"]'), 'npm run e2e')
  await act(async () => container.querySelector('.allowed-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expectNoWrites()
  await click('Change')
  expect(api.pickFolder).toHaveBeenCalledExactlyOnceWith('p', true)
  expect(field('Folder').textContent).toContain('/new')
  expect(api.setFolderPath).not.toHaveBeenCalled()
  await click('Save')
  expect(api.setAllowed).toHaveBeenCalledExactlyOnceWith('p', ['npm run e2e'])
  expect(api.setFolderPath).toHaveBeenCalledExactlyOnceWith('p', '/new', true)
  await act(async () => container.querySelector('[aria-label="Stop working in this folder"]').click())
  expect(api.clearFolder).not.toHaveBeenCalled()
  await click('Save')
  expect(api.clearFolder).toHaveBeenCalledExactlyOnceWith('p')
})

it('restores all edited fields on Cancel', async () => {
  await render()
  await change(field('Review'), 'reviewer')
  await change(field('Maximum diff size'), '80000')
  await act(async () => field('Move waiting tasks to free agents').click())
  await click('Cancel', 1)
  expect(field('Review').value).toBe('person')
  expect(field('Maximum diff size').value).toBe('60000')
  expect(field('Move waiting tasks to free agents').checked).toBe(true)
  expect(buttons('Save').map(button => button.disabled)).toEqual([true, true])
  expect(container.querySelector('.project-setting-label small')).toBeNull()
  expectNoWrites()
})

it.each([
  ['Maximum changed lines', '5001', 'Changed lines must be a whole number from 0 to 5,000.'],
  ['Maximum diff size', '999', 'Diff size must be a whole number from 1,000 to 200,000 characters.'],
  ['Maximum diff size', '200001', 'Diff size must be a whole number from 1,000 to 200,000 characters.'],
  ['Longest time for one check', '61', 'Check time must be a whole number from 5 to 60 minutes.'],
  ['Review limit', '-1', 'The Review limit is a whole number'],
  ['Task code prefix', 'PR', 'PR looks like a pull request. Pick another key.'],
])('rejects an invalid %s before saving any settings', async (label, value, message) => {
  await render()
  await change(field('Review'), 'reviewer')
  await change(field(label), value)
  await click('Save')
  expect(field(label).parentElement.querySelector('[role="alert"]').textContent).toContain(message)
  expect(field(label).value).toBe(value)
  expectNoWrites()
})

it('reports partial saves and retries only the settings that failed', async () => {
  api.setAccess.mockRejectedValueOnce(new Error('Access could not be saved'))
  await render()
  await change(field('Access'), 'full')
  await change(field('Review'), 'reviewer')
  await click('Save')
  expect(field('Access').parentElement.querySelector('[role="alert"]').textContent).toBe('Access could not be saved')
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved: Review. Not saved: Access.')
  expect(field('Access').value).toBe('full')
  expect(field('Access').closest('.project-setting').textContent).toContain('Changed')
  expect(field('Review').value).toBe('reviewer')
  await click('Save')
  expect(api.setReview).toHaveBeenCalledOnce()
  expect(api.setAccess).toHaveBeenCalledTimes(2)
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved')
})

it('disables both Save buttons while a write is pending', async () => {
  let finish
  api.setReview.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await render()
  await change(field('Review'), 'reviewer')
  await click('Save')
  expect(buttons('Save').map(button => button.disabled)).toEqual([true, true])
  await click('Save', 1)
  expect(api.setReview).toHaveBeenCalledOnce()
  await act(async () => finish(project))
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved')
})

it('preserves disabled self repair from existing projects', async () => {
  await render({ project: { ...project, selfRepair: false } })
  expect(field('Stuck work').value).toBe('ask')
})

it('enables moving waiting tasks by default and saves the switch', async () => {
  await render()
  expect(field('Move waiting tasks to free agents').checked).toBe(true)
  await act(async () => field('Move waiting tasks to free agents').click())
  await click('Save')
  expect(api.setRebalanceWaiting).toHaveBeenCalledWith('p', false)
  await render({ project: { ...project, rebalanceWaiting: false } })
  expect(field('Move waiting tasks to free agents').checked).toBe(false)
})

it('saves the routing computer and task moves together and shows the saved choice when reopened', async () => {
  let savedProject = project
  api.setRouter.mockImplementation(async (_id, choice) => {
    savedProject = choice === null ? project : {
      ...project, router: { nodeId: 'mac', name: 'Mac Studio', moves: choice.moves },
    }
    return savedProject
  })
  const open = async () => {
    await render({ localId: 'mac', project: savedProject })
    await click('Routing')
  }
  const reopen = async () => {
    await act(async () => root.render(null))
    await open()
  }

  await open()
  expect(field('Who routes').selectedOptions[0].text).toBe('Nobody')
  expect(container.querySelector('[role="switch"]')).toBeNull()
  await change(field('Who routes'), 'here')
  expectNoWrites()
  await click('Save')
  expect(api.setRouter).toHaveBeenCalledExactlyOnceWith('p', { here: true, moves: true })
  await reopen()
  expect(field('Who routes').selectedOptions[0].text).toBe('This computer (moves tasks)')
  expect(buttons('Save').every(button => button.disabled)).toBe(true)

  await change(field('Who routes'), 'nobody')
  await click('Save')
  expect(api.setRouter.mock.calls).toEqual([['p', { here: true, moves: true }], ['p', null]])
  await reopen()
  expect(field('Who routes').selectedOptions[0].text).toBe('Nobody')
})

it('shows both takeover orders in Routing and saves reordered computers', async () => {
  const start = {
    ...project,
    routingOrder: ['mac', 'mini', 'linux'],
    mergingOrder: ['mini', 'mac', 'linux'],
    takeoverComputerNames: { mini: 'Mac mini', linux: 'Linux workstation' },
  }
  await render({ project: start })
  await click('Routing')

  const routing = field('Routing takeover order')
  const merging = field('Merging takeover order')
  const names = list => [...list.querySelectorAll('li span')].map(name => name.textContent)
  const move = (list, label) => list.querySelector(`button[aria-label="${label}"]`)
  expect(routing.closest('section').hidden).toBe(false)
  expect(merging.closest('section').hidden).toBe(false)
  expect(names(routing)).toEqual(['Mac Studio', 'Mac mini', 'Linux workstation'])
  expect(names(merging)).toEqual(['Mac mini', 'Mac Studio', 'Linux workstation'])
  expect(move(routing, 'Move Mac Studio up').disabled).toBe(true)
  expect(move(merging, 'Move Linux workstation down').disabled).toBe(true)

  await act(async () => move(routing, 'Move Linux workstation up').click())
  await act(async () => move(merging, 'Move Mac mini down').click())
  expect(names(routing)).toEqual(['Mac Studio', 'Linux workstation', 'Mac mini'])
  expect(names(merging)).toEqual(['Mac Studio', 'Mac mini', 'Linux workstation'])
  expectNoWrites()
  await click('Save')
  expect(api.update).toHaveBeenCalledExactlyOnceWith('p', {
    routingOrder: ['mac', 'linux', 'mini'],
    mergingOrder: ['mac', 'mini', 'linux'],
  })
  expect(buttons('Save').every(button => button.disabled)).toBe(true)
})

it.each([
  [{ nodeId: 'mac', name: 'Mac Studio', moves: false }, 'This computer', 'here', { here: true, moves: true }],
  [{ nodeId: 'studio', name: 'Studio' }, 'Studio', 'elsewhere', { moves: true }],
])('keeps a saved watch-only router until an active routing choice is saved', async (router, name, choice, update) => {
  await render({ localId: 'mac', project: { ...project, router } })
  await click('Routing')
  const picker = field('Who routes')
  expect(picker.selectedOptions[0].text).toBe(name + ' (watches only)')
  expect(picker.selectedOptions[0].disabled).toBe(true)
  expect(picker.closest('.project-setting').textContent).toContain('only records potential task moves in the journal')
  expect(buttons('Save').every(button => button.disabled)).toBe(true)
  await change(field('The merging computer builds'), 'any')
  await click('Save')
  expect(api.setRouter).toHaveBeenCalledExactlyOnceWith('p', { settings: { mergerBuilds: 'any' } })
  expect(picker.selectedOptions[0].text).toBe(name + ' (watches only)')

  await change(picker, choice)
  await click('Cancel')
  expect(picker.selectedOptions[0].text).toBe(name + ' (watches only)')
  await change(picker, choice)
  await click('Save')
  expect(api.setRouter.mock.calls[1]).toEqual(['p', update])
  expect(picker.selectedOptions[0].text).toBe(name + ' (moves tasks)')
})

it('shows the selected remote router on a paired device with the control disabled', async () => {
  const shared = { ...project, router: { nodeId: 'kitchen', name: 'Kitchen Mac' } }
  await act(async () => root.render(<OnDevice.Provider value>
    <ProjectSettings project={shared} crews={crews} localId="mac" readOnly={false} onCloseCycle={close} />
  </OnDevice.Provider>))
  expect(field('Who routes').selectedOptions[0].text).toBe('Kitchen Mac (watches only)')
  expect(field('Who routes').disabled).toBe(true)
  expect(field('Longest time for one check').disabled).toBe(true)
  expect(buttons('Save')).toHaveLength(0)
  expect(buttons('Cancel')).toHaveLength(0)
  expect(container.textContent).not.toContain('Export as desk')
  const controls = [...container.querySelectorAll('input, select, textarea')]
  expect(controls.length).toBeGreaterThan(0)
  expect(controls.every(control => control.disabled)).toBe(true)
})

it('warns once per unlinked task owner when this computer routes', async () => {
  const projectTasks = [
    { projectId: 'p', ownerNode: 'studio', ownerName: 'Studio Mac' },
    { projectId: 'p', ownerNode: 'kitchen', ownerName: 'Kitchen Mac' },
    { projectId: 'p', ownerNode: 'kitchen', ownerName: 'Kitchen Mac' },
    { projectId: 'p', ownerNode: 'mac', ownerName: 'Mac Studio' },
  ]
  const props = { localId: 'mac', linkedNodes: [{ id: 'studio', state: 'offline' }], projectTasks }
  const warning = 'Kitchen Mac is not linked to this computer, so its tasks are not routed.'
  await render(props)
  expect(container.textContent).not.toContain(warning)

  await render({ ...props, project: { ...project, router: { nodeId: 'mac', name: 'Mac Studio' } } })
  expect([...container.querySelectorAll('p')].filter(line => line.textContent.includes('its tasks are not routed.')).map(line => line.textContent)).toEqual([warning])
})

it('stages and saves project computer exclusions with routing off', async () => {
  await render()
  await click('Routing')
  const input = field('Computers left out of new tasks').querySelector('input')
  expect(input.checked).toBe(false)
  await act(async () => input.click())
  expectNoWrites()
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { excludedBuildNodes: ['mac'] })
  expect(input.checked).toBe(true)
  await act(async () => input.click())
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { excludedBuildNodes: [] })
})

it('defaults agents to Builds tasks and saves per-agent choices with routing off', async () => {
  const reviewer = { id: 'reviewer', name: 'Reviewer', role: 'reviewer' }
  await render({ crews: [{ ...crews[0], agents: [...crews[0].agents, reviewer] }] })
  await click('Routing')
  const [builder, review] = field('Builds tasks').querySelectorAll('input')
  expect(builder.checked).toBe(true)
  expect(review.checked).toBe(true)
  await act(async () => review.click())
  expectNoWrites()
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { excludedBuildAgents: ['mac:reviewer'] })
  expect(builder.checked).toBe(true)
  expect(review.checked).toBe(false)
  await act(async () => review.click())
  await click('Save')
  expect(api.update).toHaveBeenLastCalledWith('p', { excludedBuildAgents: [] })
})

it('saves reviewer exclusions independently of builder exclusions', async () => {
  const reviewer = { id: 'review', name: 'Reviewer', role: 'reviewer' }
  await render({ crews: [{ ...crews[0], agents: [...crews[0].agents, reviewer] }] })
  await click('Routing')
  const choices = container.querySelector('[aria-label="Reviews tasks"]')
  const inputs = choices.querySelectorAll('input')
  expect(inputs).toHaveLength(1)
  await act(async () => inputs[0].click())
  await click('Save')
  expect(api.update).toHaveBeenCalledExactlyOnceWith('p', { excludedReviewAgents: ['mac:review'] })
})

it.each([
  ['Builds tasks', 'excludedBuildAgents', 'developer'],
  ['Reviews tasks', 'excludedReviewAgents', 'reviewer'],
])('clears just the selected removed agent from %s when saved', async (label, key, role) => {
  const missing = ['mac:old-first', 'away:old-second', 'mac:old-third']
  const current = 'mac:codex'
  let stored = { ...project, [key]: [missing[0], current, missing[1], missing[2]] }
  api.update.mockImplementation(async (_, patch) => (stored = { ...stored, ...patch }))
  const roster = [{ ...crews[0], agents: [{ ...crews[0].agents[0], role }] }]
  const open = async () => {
    await render({ project: stored, crews: roster })
    await click('Routing')
    return field(label)
  }
  const removed = choices => [...choices.querySelectorAll('span')].filter(span => span.textContent === 'Removed agent')
  const expectCurrent = choices => {
    expect(choices.querySelectorAll('input')).toHaveLength(1)
    expect(choices.querySelector('label').textContent).toContain('Codex')
    expect(choices.querySelector('input').checked).toBe(false)
  }

  const choices = await open()
  expect(removed(choices)).toHaveLength(3)
  for (const id of missing) expect(choices.closest('section').textContent).not.toContain(id)
  expectCurrent(choices)
  await click('Clear', 1)
  expect(removed(choices)).toHaveLength(2)
  expectNoWrites()
  await click('Save')
  expect(api.update).toHaveBeenCalledExactlyOnceWith('p', { [key]: [missing[0], current, missing[2]] })

  await act(async () => root.render(null))
  const reopened = await open()
  expect(removed(reopened)).toHaveLength(2)
  expectCurrent(reopened)
  expect(buttons('Save')[0].disabled).toBe(true)
})

it('shows and saves the three routing choices only when a router is set', async () => {
  const linkedCrew = { nodeId: 'studio', short: 'Studio', agents: [
    { id: 'codex', name: 'Codex', role: 'developer' },
    { id: 'review', name: 'Reviewer', role: 'reviewer' },
  ] }
  const props = { crews: [...crews, linkedCrew] }
  const labels = ['Computers that take moved tasks', 'Builders the router may use', 'The merging computer builds']
  await render(props)
  for (const label of labels) expect(container.textContent).not.toContain(label)

  const router = { nodeId: 'mac', name: 'Mac Studio', moves: true }
  await render({ ...props, project: { ...project, router } })
  const computers = field(labels[0]).querySelectorAll('input')
  const builders = field(labels[1]).querySelectorAll('input')
  const merger = field(labels[2])
  expect([...computers, ...builders].map(input => input.checked)).toEqual([true, true, true, true])
  expect([...field(labels[1]).querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label')))
    .toEqual([crews[0].short, 'Studio'])
  expect(merger.value).toBe('last')
  expect([...merger.options].map(option => option.text)).toEqual(['Only when no other computer can', 'Never', 'Like any other'])
  await act(async () => computers[1].click())
  await act(async () => builders[0].click())
  await change(merger, 'never')
  expectNoWrites()
  await click('Save')
  expect(api.setRouter).toHaveBeenCalledExactlyOnceWith('p', {
    settings: { excluded: ['studio'], builders: ['studio:codex'], mergerBuilds: 'never' },
  })
  await render({ ...props, project: { ...project, router: { ...router, settings: {
    excluded: ['studio'], builders: ['studio:codex'], mergerBuilds: 'never',
  } } } })
  expect([...computers, ...builders].map(input => input.checked)).toEqual([true, false, false, true])
  expect(merger.value).toBe('never')
  await change(merger, 'any')
  await click('Save')
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { settings: { mergerBuilds: 'any' } })
})

it('saves a takeover with task moves enabled and any edited routing preferences', async () => {
  await render({ localId: 'mac', project: { ...project, router: { nodeId: 'studio', name: 'Studio', moves: true } } })
  await click('Routing')
  await change(field('Who routes'), 'here')
  await change(field('The merging computer builds'), 'never')
  expectNoWrites()
  await click('Save')
  expect(api.setRouter).toHaveBeenCalledExactlyOnceWith('p', { here: true, moves: true, settings: { mergerBuilds: 'never' } })
  expect(field('Who routes').selectedOptions[0].text).toBe('This computer (moves tasks)')
  expect(buttons('Save').every(button => button.disabled)).toBe(true)
})


it('saves built-in and custom project themes and clears them with None', async () => {
  const custom = { name: 'Studio', scheme: 'dark', version: 1, tokens: { '--text': '#abcdef' } }
  window.perkosTheme = {
    themes: { copper: { label: 'Copper' }, studio: { label: 'Studio' } },
    getCustomTheme: id => id === 'studio' ? custom : undefined,
  }
  try {
    await render()
    const picker = field('Project theme')
    expect(picker.closest('section').hidden).toBe(true)
    await click('Appearance')
    expect(picker.closest('section').hidden).toBe(false)
    expect([...picker.options].map(option => option.textContent)).toEqual(['None', 'Copper', 'Studio'])
    for (const [index, theme] of ['copper', custom, null].entries()) {
      await change(picker, JSON.stringify(theme))
      await click('Save')
      expect(api.update).toHaveBeenNthCalledWith(index + 1, 'p', { theme })
    }
    await render({ project: { ...project, theme: { ...custom, name: 'Shared palette' } } })
    expect(picker.selectedOptions[0].textContent).toBe('Shared palette')
  } finally {
    delete window.perkosTheme
  }
})

it('shows commands another computer allowed, waiting or declined, with Approve and Remove', async () => {
  api.decideAllowed = vi.fn().mockResolvedValue(project)
  api.removeAllowed = vi.fn().mockResolvedValue(project)
  await render({ project: { ...project, allow: ['npm test'], allowWaiting: ['npm run e2e'], allowDeclined: ['npm run deploy'] } })
  const group = container.querySelector('[aria-label="Commands allowed on another computer"]')
  expect(group.textContent).toContain('npm run e2e Waiting for you')
  expect(group.textContent).toContain('npm run deploy Declined')
  await act(async () => container.querySelector('[aria-label="Approve npm run deploy"]').click())
  expect(api.decideAllowed).toHaveBeenCalledWith('p', ['npm run deploy'], true)
  await act(async () => container.querySelector('[aria-label="Remove npm run e2e"]').click())
  expect(api.removeAllowed).toHaveBeenCalledWith('p', ['npm run e2e'])
  expect(api.setAllowed).not.toHaveBeenCalled()

  await render({ project })
  expect(container.querySelector('[aria-label="Commands allowed on another computer"]')).toBeNull()
})

it('requires a separate confirmation before applying a previewed Desk version', async () => {
  const next = { from: 1, to: 2, name: 'Support', description: 'Updated Desk', changes: ['Description'] }
  window.perkos.desks = {
    importFile: vi.fn().mockResolvedValue('preview-1'),
    updateFromFile: vi.fn().mockResolvedValue(next),
  }
  await render({ project: { ...project, desk: { id: 'support', version: 1, descriptor: {} } } })
  await click('Audit')
  await click('Choose Desk update file')
  expect(container.querySelector('[aria-label="Desk version"]').textContent).toContain('Version 1 → 2')
  expect(window.perkos.desks.updateFromFile).toHaveBeenCalledExactlyOnceWith('p', 'preview-1')
  await click('Cancel Desk update')
  expect(window.perkos.desks.updateFromFile).toHaveBeenCalledOnce()
  await click('Choose Desk update file')
  await click('Apply Desk update')
  expect(window.perkos.desks.updateFromFile).toHaveBeenLastCalledWith('p', 'preview-1', 1)
  expect(container.querySelector('[aria-label="Desk version"] [role="status"]').textContent).toContain('version 2')
})
