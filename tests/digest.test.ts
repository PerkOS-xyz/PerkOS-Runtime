import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { COMPUTER_ONLY, createApi, NOT_FOR_AN_AGENT, PERSON_APPROVALS, VIEW_ONLY, WINDOW_ONLY, type ApiHost } from '../src/main/api'
import { dailyHour, setDailyHour, watchDigest } from '../src/main/digest'
import type { TaskMilestone } from '../src/main/milestones'
import { DIGEST_DAY_MS } from '../src/shared/reports'

const projects = ['first', 'second', 'empty'].map(id => ({ id, name: id }))
function setup(dataDir: string) {
  const ctx = new Context()
  ctx.provide('projects')
  ctx.provide('coordinator')
  ctx.provide('db')
  ctx.set('db', { dataDir })
  ctx.set('projects', {
    list: () => projects,
    board: (id: string) => id === 'empty' ? [] : [{ id, projectId: id, name: 'Building', status: 'In progress', updatedAt: 1 }],
  })
  ctx.set('coordinator', { messages: () => [] })
  return ctx
}

it('emits after the chosen local hour once per day, persists the range across restart, and respects Off', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-digest-'))
  const events: TaskMilestone[] = []
  vi.useFakeTimers()
  const start = () => {
    const ctx = setup(dataDir)
    ctx.on('task/milestone', event => { events.push(event) })
    watchDigest(ctx, dataDir)
    return ctx
  }
  vi.setSystemTime(new Date(2026, 10, 18, 17, 58))
  let ctx = start()
  try {
    expect(dailyHour(dataDir)).toBe(18)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events.map(event => event.projectId)).toEqual(['first', 'second'])
    const first = Date.now()
    expect(events[0]).toMatchObject({ milestone: 'digest', digest: { since: first - DIGEST_DAY_MS, until: first } })
    expect(events[0]?.taskId).toBeUndefined()
    await ctx.fiber.dispose()
    ctx = start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events).toHaveLength(2)
    setDailyHour(dataDir, 20)
    vi.setSystemTime(new Date(2026, 10, 19, 19, 58))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events.map(event => event.projectId)).toEqual(['first', 'second', 'first', 'second'])
    expect(events[2]?.digest).toMatchObject({ since: first, until: Date.now() })
    setDailyHour(dataDir, null)
    vi.setSystemTime(new Date(2026, 10, 20, 21))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(events).toHaveLength(4)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('lets view devices and coordinators read summaries and refuses changes by view devices', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-digest-api-'))
  const ctx = setup(dataDir)
  try {
    const host: ApiHost = { local: false, pickFolder: async () => undefined, openExternal: async () => undefined }
    const view = createApi(ctx, { ...host, scope: 'view' }).handlers
    const coordinator = createApi(ctx, { ...host, scope: 'coordinate' }).handlers
    const agent = createApi(ctx, { ...host, peer: 'linked', asking: { for: { kind: 'agent', agentId: 'builder' } } }).handlers
    const local = createApi(ctx, { ...host, local: true }).handlers
    expect(view['reports.digest']!('first', 0)).toEqual([expect.objectContaining({ projectId: 'first' })])
    expect(coordinator['reports.digest']!()).toEqual(['first', 'second'].map(projectId => expect.objectContaining({ projectId })))
    expect(view['reports.dailyHour']!()).toBe(18)
    expect(() => view['reports.setDailyHour']!(9)).toThrow(VIEW_ONLY)
    expect(() => agent['reports.setDailyHour']!(9)).toThrow(NOT_FOR_AN_AGENT)
    expect(local['reports.setDailyHour']!(null)).toBeNull()
    expect(view['reports.dailyHour']!()).toBeNull()
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('preserves the protected call lists', () => {
  expect([...COMPUTER_ONLY]).toEqual([
    'bots.create', 'bots.update', 'bots.remove', 'bots.copy', 'bots.checkAccess', 'tasks.writeFile', 'tasks.finishEditing', 'tasks.runFreshChecks',
    'chats.setAccess', 'projects.setAccess', 'projects.setAllowed',
    'projects.setFolderPath', 'projects.clearFolder', 'projects.folderStart', 'projects.folderJob', 'projects.folderCancel', 'projects.folderDecide',
    'chats.setFolderPath', 'chats.clearFolder',
    'projects.git.branch', 'projects.git.commit', 'projects.git.push', 'projects.git.pull', 'projects.git.openPullRequest',
    'desks.create', 'desks.pickFolder', 'desks.look', 'desks.pluginReviews', 'nodes.setBuilderLimit',
  ])
  expect([...WINDOW_ONLY]).toEqual([
    'kernelExecution.view', 'kernelExecution.start', 'kernelExecution.retryDetails', 'kernelExecution.retry', 'kernelExecution.follow',
    'kernelExecution.cloudBoard', 'kernelExecution.startCloudBoard', 'kernelExecution.openCloudReviewPlan',
    'kernelExecution.previewCloudTransfer', 'kernelExecution.confirmCloudTransferPreview', 'kernelExecution.reserveCloudTransfer',
    'kernelExecution.cancelCloudTransferApproval', 'kernelExecution.selectCloudTransferTask', 'kernelExecution.openCloudArchiveApproval',
    'kernelExecution.loadCloudTransferArchive', 'kernelExecution.cloudStagingApproval', 'kernelExecution.stageCloudTransferArchive', 'kernelExecution.openCloudMaterializationApproval', 'kernelExecution.materializeCloudTransferTask', 'kernelExecution.openCloudActivationApproval', 'kernelExecution.activateCloudTransferTask',
    'kernelExecution.provisionCloudReservationKey',
    'desks.activationSummary', 'lend.grant', 'remote.lendingAudit', 'remote.exportLendingAudit', 'remote.reconcileLendingAudit',
    'nodes.approveUpdateRelease', 'home.stageDeskConfirmation', 'tasks.askDeskHandoffRecipient', 'tasks.previewLinkedDeskHandoff', 'tasks.sendLinkedDeskOffer', 'tasks.decideLinkedDeskOffer', 'tasks.prepareLinkedDeskFollowUp', 'tasks.getLinkedDeskOfferResult', 'tasks.linkedDeskOfferCheck', 'tasks.linkedDeskOfferFile', 'tasks.linkedDeskOfferDiff', 'tasks.linkedDeskOfferCapture', 'chats.knowledgeEvidence', 'projects.shareRepository', 'runtimes.setTrustedRoute', 'knowledge.setPrivacy', 'nodes.workFolder', 'nodes.chooseWorkFolder', 'nodes.cleanUp', 'projects.decideCleanup',
    'desks.importFile', 'desks.updateFromFile', 'projects.previewDeskExport', 'projects.saveDeskExport',
    'projects.setRouter', 'projects.decideAllowed', 'projects.removeAllowed', 'router.takes', 'router.setTakes',
    'logs.export', 'projects.exportAudit', 'projects.exportDesk', 'health.saveReport', 'health.setWatchdog', 'diagnostics.report', 'projects.folder', 'projects.file',
    'terminal.open', 'terminal.openProject', 'terminal.openTask',
    'terminal.write', 'terminal.resize', 'terminal.close',
    'desks.reusableProfiles', 'desks.profilePreview', 'desks.assignProfile',
    'tasks.createDeskHandoffFollowUp',
  ])
  expect([...PERSON_APPROVALS]).toEqual([
    'tasks.approve', 'tasks.approveFolderDelivery', 'tasks.linkFolderCriterionEvidence', 'tasks.linkReviewCriterionEvidence', 'tasks.commentOnReview',
    'tasks.mergeDecision', 'tasks.windowMergeDecision', 'plans.approve',
    'chats.answer', 'nodes.acceptUpdateRelease', 'projects.setReview', 'projects.setMergePolicy', 'tasks.finishLinkedReplacementReview',
  ])
})
