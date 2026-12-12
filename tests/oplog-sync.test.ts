import { legacyComputer, linkComputers } from './link-fixture'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { linkCall, linkGrants } from '../src/main/link-permission'
import { LINK_ACTIONS, type CoreEvent, type ReviewRecord } from '../src/shared/contract'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { projectChatId } from '../src/shared/chats'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Repair } from '../src/main/core/repair'
import { Home } from '../src/main/core/home'
import { Knowledge } from '../src/main/core/knowledge'
import { OWNER_OPEN_REVIEW_RULES, reviewRuleData, reviewRuleDigest, type KnowledgeSourceSpan } from '../src/main/core/knowledge/receipts'
import { ProjectChat } from '../src/main/core/project-chat'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { reviewPrompt, reviewSource, Work } from '../src/main/core/work'
import { Bots } from '../src/main/core/bots'
import { fileBox } from '../src/main/core/file-box'
import { Nodes } from '../src/main/core/nodes'
import { OPLOG_PROOF, signedBy } from '../src/main/core/node-key'
import { type ApplyReport, CHECKPOINT_SYNC, MAX_BATCH, OpLog, OplogCatchUpError } from '../src/main/core/oplog'
import { markersFrom, OplogSync, untrustedMarkers } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess, type LinkReachRequest } from '../src/main/remote'
import { freePort } from './free-port'
import { recoveryScript } from '../src/main/core/auto-update'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { Health } from '../src/main/core/health'
import { journalPerformance, MINUTE_MS } from '../src/main/core/perf'
import { NodeLink } from '../src/main/core/node-link'
import type { WebSocket } from 'ws'
import { Log } from '../src/main/core/log'
import { backupDatabase, restoreMarker } from '../src/main/core/update-backup'
import { pendingRollbackFile, recoverUpdate, UPDATE_RESTORED } from '../src/main/core/update-restore'

const folders: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-oplog-sync-'))
  folders.push(dir)
  return dir
}

interface Machine { ctx: Context; dataDir: string; remote?: RemoteAccess; port: number }
const machines: Machine[] = []

async function machine(serve: boolean, dataDir = tempDir(), port?: number): Promise<Machine> {
  const ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Log, { dataDir })
  await recoverUpdate(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(OplogSync)
  const made: Machine = { ctx, dataDir, port: port ?? await freePort() }
  if (serve) {
    made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: made.port })
    await made.remote.enable()
  }
  machines.push(made)
  return made
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 15))
  if (!check()) throw new Error('timed out waiting')
}

/** A laptop linked to a home node, with the first sync done. */
async function pair({ manual = false } = {}): Promise<{ laptop: Machine; home: Machine; homeId: string }> {
  const home = await machine(true)
  const laptop = await machine(false)
  // Install before linking so there is no pending automatic pass to race the manual one.
  if (manual) vi.spyOn(laptop.ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
  const node = await linkComputers(laptop.ctx.nodes, home.remote!)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await laptop.ctx.oplogSync.sync(node.id)
  return { laptop, home, homeId: node.id }
}

afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.each(['current', 'masked', 'legacy', 'status only'] as const)('verifies Open rules from an authenticated linked reviewer (%s)', async mode => {
  const { home, laptop, homeId } = await pair({ manual: true })
  const owner = home.ctx
  const reviewer = laptop.ctx
  await owner.plugin(Knowledge, { dir: join(home.dataDir, 'knowledge') })
  await reviewer.plugin(Runtimes)
  await reviewer.plugin(Chats, { dataDir: laptop.dataDir })
  await reviewer.plugin(Work, { dataDir: laptop.dataDir, reviewSpacingMs: 0 })
  if (mode === 'legacy') {
    const work = reviewer.work as unknown as { acknowledgeReviewRules(record: ReviewRecord, rules: string): void }
    vi.spyOn(work, 'acknowledgeReviewRules').mockImplementation(() => {})
  }
  let sentPrompt: string | undefined
  let release = () => {}
  const ready = new Promise<void>(resolve => { release = resolve })
  reviewer.effect(() => reviewer.runtimes.add({
    id: 'ollama',
    status: async () => ({ id: 'ollama', label: 'Synthetic reviewer', where: 'Test', local: mode !== 'masked', routeClass: mode === 'masked' ? 'own-vendor' : 'local',
      state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      sentPrompt ??= request.messages[0]?.content
      yield { type: 'status', text: 'Waiting for the model' }
      await ready
      if (mode !== 'status only') yield { type: 'text', delta: 'Which seal applies?\nDECISION: direction\nVERDICT: ask the person' }
    },
  }))
  const reviewAgent = reviewer.bots.create({ name: 'Synthetic reviewer', role: 'reviewer', runtime: 'ollama', model: 'm', instructions: '' })
  const project = owner.projects.create({ orgId: owner.orgs.active(), name: 'Loopback review' })
  owner.projects.setReview(project.id, 'reviewer')
  if (mode === 'masked') owner.projects.update(project.id, { sanitizeKnowledge: true })
  reviewer.projects.adopt(owner.projects.project(project.id)!)
  const scope = `project:${project.id}`
  const rule = owner.knowledge.write(scope, {
    title: 'Open seal rule', category: 'Rules', body: 'Check the copper seal. Contact open-seal@example.test.',
  })
  const privateBody = 'Private shelf instructions.'
  const privateRule = owner.knowledge.write(scope, { title: 'Private seal rule', category: 'Rules', body: privateBody })
  owner.knowledge.setPrivacy({ kind: 'note', id: privateRule.id }, 'private')
  const item = owner.projects.createTask({ projectId: project.id, name: 'Check seal', prompt: 'Inspect the change.', ownerNode: homeId })
  const reviewId = 'remote-seal-review'
  const attempt = { attemptId: `${item.id}:1`, runId: 'delivered-seal', runNumber: 1, agentId: 'builder' }
  const task = owner.projects.record(item.id, { status: 'Review', attempt, reviewAttempt: reviewId })
  const spans: KnowledgeSourceSpan[] = []
  const rules = owner.knowledge.rules(project.id, owner.knowledge.privacyFilter(undefined), undefined, spans)
  const node = reviewer.nodes.self()
  const queued: ReviewRecord = {
    id: reviewId, projectId: project.id, taskId: task.id, round: 1, agentId: reviewAgent.id, agentName: reviewAgent.name,
    nodeId: node.id, nodeName: node.name, source: reviewSource(task), attempt,
    prompt: reviewPrompt({ ...task, rules, rulesPrivacy: OWNER_OPEN_REVIEW_RULES }, 'Diff for the seal.'),
    state: 'queued', note: '', createdAt: Date.now(),
  }
  owner.projects.createReview(queued, { text: rules, spans })
  const api = createApi(owner, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
  const evidence = () => api.handlers['tasks.knowledgeEvidence']!(project.id, task.id)
  const ownerDigest = () => owner.oplog.authored(scope, 'review', reviewId, node.id, 'evidence').openRulesReceipt
  try {
    expect(evidence()).toBeUndefined()
    // The owner knows the digest, but only the assigned reviewer can write a receipt.
    owner.oplog.write(scope, 'review', reviewId, { openRulesReceipt: reviewRuleDigest(queued, reviewRuleData(queued.prompt)!.rules!) })
    expect(owner.oplog.authored(scope, 'review', reviewId, homeId, 'evidence').openRulesReceipt).toBeUndefined()
    await reviewer.oplogSync.sync(homeId, [scope])
    await reviewer.work.reviewTasks()
    await expect.poll(() => sentPrompt).toContain('Check the copper seal.')
    expect(sentPrompt).toContain(mode === 'masked' ? 'Contact [EMAIL_1].' : 'Contact open-seal@example.test.')
    if (mode === 'masked') expect(sentPrompt).not.toContain('open-seal@example.test')
    expect(sentPrompt).not.toContain(privateRule.title)
    expect(sentPrompt).not.toContain(privateBody)
    expect(ownerDigest()).toBeUndefined()
    expect(evidence()).toBeUndefined()
    release()
    await expect.poll(() => reviewer.projects.reviewRecord(project.id, reviewId)?.state).toBe(mode === 'status only' ? 'failed' : 'asked the person')
    await reviewer.oplogSync.sync(homeId, [scope])
    if (mode === 'legacy' || mode === 'status only') {
      expect(ownerDigest()).toBeUndefined()
      expect(evidence()).toBeUndefined()
      return
    }
    expect(ownerDigest()).toMatch(/^[a-f0-9]{64}$/)
    const receiptOp = reviewer.oplog.since(scope, {}).find(op => op.entityId === reviewId && op.field === 'openRulesReceipt' && op.node === node.id)
    expect(receiptOp?.signature).toEqual(expect.any(String))
    expect(JSON.stringify(receiptOp)).not.toContain(rule.id)
    expect(JSON.stringify(receiptOp)).not.toContain(rule.title)
    expect(owner.projects.reviewSummaries(project.id)[0]).not.toHaveProperty('openRulesReceipt')
    expect(evidence()).toMatchObject({ attempt: 1, sources: [], reviewer: [{
      reviewId, deliveryId: attempt.runId, attempt: 1, round: 1, sources: [{ kind: 'rule', title: rule.title, state: 'available' }],
    }] })
    owner.knowledge.setPrivacy({ kind: 'note', id: rule.id }, 'private')
    expect(evidence()).toMatchObject({ reviewer: [{ sources: [{ kind: 'rule', state: 'restricted' }] }] })
    expect(JSON.stringify(evidence())).not.toContain(rule.title)
    owner.projects.reassign(task.id, { ownerNode: node.id, ownerName: node.name })
    expect(evidence()).toBeUndefined()
  } finally {
    release()
    api.dispose()
  }
})

it.each([
  { link: 'an own-computer link with no incoming grant', may: undefined, allowed: true },
  { link: 'an own-computer link with a see-only incoming grant', may: ['see state'], allowed: false },
  { link: 'a full incoming grant', may: LINK_ACTIONS, allowed: true },
] as const)('applies pulled changes from $link when allowed is $allowed', async ({ may, allowed }) => {
  const { home, laptop, homeId } = await pair({ manual: true })
  if (may !== undefined) {
    linkGrants.set(laptop.ctx.root, nodeId => nodeId === homeId
      ? { agents: 'all', projects: 'all', may: [...may], givenAt: Date.now(), givenBy: 'person', completed: 0 } : undefined)
  } else {
    expect(linkGrants.get(laptop.ctx.root)?.(homeId)).toBeUndefined()
    expect(markersFrom(laptop.ctx, homeId, 'global')).toBe('own')
  }
  const scope = 'global'
  const fields = { text: 'From the computer we dialed' }
  const [op] = home.ctx.oplog.write(scope, 'note', 'pulled', fields)
  const before = laptop.ctx.oplog.vector(scope)
  const reads = vi.spyOn(laptop.ctx.nodes, 'call')
  const warnings = async () => (await laptop.ctx.log.query({ eventPrefix: 'sync.finished', level: 'warn' })).entries
  const warned = (await warnings()).length

  // A link this computer does not take changes from is not asked for them, and nothing is refused.
  const pulled = allowed ? { applied: 1, refused: 0 } : { applied: 0, refused: 0 }
  await expect(laptop.ctx.oplogSync.sync(homeId, [scope])).resolves.toMatchObject([{ scope, pulled }])
  expect(laptop.ctx.oplog.get(scope, 'note', 'pulled')).toEqual(allowed ? fields : undefined)
  expect(laptop.ctx.oplog.vector(scope)).toEqual(allowed ? { ...before, [homeId]: op!.seq } : before)
  expect(reads.mock.calls.some(([, method]) => method === 'oplog.since')).toBe(allowed)
  expect(await warnings()).toHaveLength(warned)
  // A pull this computer's own setting declines refuses no change of the other computer.
  expect((await laptop.ctx.log.query({ eventPrefix: 'sync.refused_change' })).entries).toEqual([])
})

function receiverWindow(machine: Machine) {
  const { ctx, dataDir, port } = machine
  const remote = machine.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
  const answers: Array<(answer: boolean | undefined) => void> = []
  const confirm = vi.fn((_request: LinkReachRequest, _signal: AbortSignal) =>
    new Promise<boolean | undefined>(resolve => answers.push(resolve)))
  remote.confirmReachAtWindow = confirm
  return { remote, confirm, answers }
}

it.each(['own', 'delegated', 'guest'] as const)('checks shared reach when pulling from a %s link', async link => {
  const { home, laptop, homeId } = await pair({ manual: true })
  const { deviceId } = legacyComputer(laptop.dataDir, 'Studio', homeId)
  const { remote, confirm, answers } = receiverWindow(laptop)
  if (link === 'guest') {
    // A guest with every action but a task limit can already sync the raw log.
    remote.setLinkPermission(deviceId, { agents: 'all', projects: 'all', may: LINK_ACTIONS, taskLimit: 10 })
  }
  if (link !== 'own') remote.setLinkReach(deviceId, true)
  const project = home.ctx.projects.create({ orgId: home.ctx.orgs.active(), name: 'Cafe' })
  laptop.ctx.projects.adopt(project)
  const scope = `project:${project.id}`
  await laptop.ctx.oplogSync.sync(homeId, [scope])

  const fields = { access: 'full', allow: ['npm test'], folder: '/the/project' }
  const instructions = { instructions: 'Run the project checks.' }
  const ops = [
    ...home.ctx.oplog.write(scope, 'project', project.id, fields, 'window'),
    ...home.ctx.oplog.write(scope, 'bot', 'builder', instructions),
  ]
  const local = { folder: '/local/project' }
  laptop.ctx.oplog.write(scope, 'chat', 'local', local)
  home.ctx.oplog.write(scope, 'note', 'pulled', { text: 'Arrives with every setting.' })

  const projectState = () => laptop.ctx.oplog.get(scope, 'project', project.id)
  const botState = () => laptop.ctx.oplog.get(scope, 'bot', 'builder')
  await expect(laptop.ctx.oplogSync.sync(homeId, [scope])).resolves.toMatchObject([{
    scope, pulled: link === 'delegated' ? { applied: 5, waiting: 0 } : { applied: 1, waiting: 4 },
  }])
  expect(laptop.ctx.oplog.get(scope, 'note', 'pulled')).toEqual({ text: 'Arrives with every setting.' })
  expect(laptop.ctx.oplog.get(scope, 'chat', 'local')).toEqual(local)
  if (link === 'delegated') {
    expect(projectState()).toMatchObject(fields)
    expect(botState()).toEqual(instructions)
    expect(laptop.ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    expect(confirm).not.toHaveBeenCalled()
    return
  }

  for (const [index, op] of ops.entries()) {
    await until(() => confirm.mock.calls.length === index + 1)
    const read = op.entity === 'project' ? projectState : botState
    expect(read()?.[op.field]).toBeUndefined()
    expect(confirm.mock.calls[index]?.[0]).toMatchObject({
      computer: 'Studio', kept: true, change: { summary: expect.stringContaining('"Cafe"') },
    })
    answers[index]!(true)
    await until(() => JSON.stringify(read()?.[op.field]) === JSON.stringify(op.value))
  }
  expect(laptop.ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
  expect(confirm).toHaveBeenCalledTimes(4)
  const entries = (await laptop.ctx.log.query({ eventPrefix: 'sync.reach_' })).entries
  for (const op of ops) {
    for (const result of ['held', 'accepted']) {
      expect(entries).toContainEqual(expect.objectContaining({
        event: `sync.reach_${result}`, projectId: project.id,
        data: { peerNodeId: homeId, author: homeId, field: op.field, opId: op.id },
      }))
    }
  }
})

it('reopens held reach after restart and keeps a refusal through the next pull', async () => {
  const { home, laptop, homeId } = await pair()
  const project = home.ctx.projects.create({ orgId: home.ctx.orgs.active(), name: 'Cafe' })
  laptop.ctx.projects.adopt(project)
  const scope = `project:${project.id}`
  const [access] = home.ctx.oplog.write(scope, 'project', project.id, { access: 'full' })
  home.ctx.oplog.write(scope, 'project', project.id, { folder: '/from/studio' })
  await laptop.ctx.oplogSync.sync(homeId, [scope])
  expect(laptop.ctx.oplog.get(scope, 'project', project.id)).not.toHaveProperty('access')
  expect(laptop.ctx.oplog.get(scope, 'project', project.id)).not.toHaveProperty('folder')

  await laptop.ctx.fiber.dispose()
  machines.splice(machines.indexOf(laptop), 1)
  const restarted = await machine(false, laptop.dataDir)
  const { remote, confirm, answers } = receiverWindow(restarted)
  remote.askSharedReach()
  await until(() => confirm.mock.calls.length === 1)
  expect(confirm.mock.calls[0]?.[0].change.summary).toContain('Full access')
  answers[0]!(false)
  await until(() => confirm.mock.calls.length === 2)
  expect(confirm.mock.calls[1]?.[0].change.detail).toBe('/from/studio')
  answers[1]!(true)
  await until(() => restarted.ctx.oplog.get(scope, 'project', project.id)?.folder === '/from/studio')

  await until(() => restarted.ctx.nodes.list()[0]?.state === 'online')
  await restarted.ctx.oplogSync.sync(homeId, [scope])
  expect(restarted.ctx.oplog.get(scope, 'project', project.id)).not.toHaveProperty('access')
  expect(confirm).toHaveBeenCalledTimes(2)
  expect((await restarted.ctx.log.query({ eventPrefix: 'sync.reach_refused' })).entries).toContainEqual(expect.objectContaining({
    projectId: project.id, data: { peerNodeId: homeId, author: homeId, field: 'access', opId: access!.id },
  }))
})

it('pulls a lent project over a one-way read-only link only while its lender keeps a full grant here', async () => {
  const { home, laptop, homeId } = await pair({ manual: true })
  const project = home.ctx.projects.create({ orgId: home.ctx.orgs.active(), name: 'Lent project' })
  laptop.ctx.projects.adopt(project)
  const scope = `project:${project.id}`
  const remote = home.remote!
  remote.setLinkPermission(remote.status().devices[0]!.id, { agents: 'all', projects: [project.id], may: ['see state'] })
  await until(() => laptop.ctx.nodes.sharingFrom(homeId)?.syncWrites === false)
  expect(laptop.ctx.nodes.takesOplogCheckpointsFrom(homeId)).toBe(false)
  expect(linkGrants.get(laptop.ctx.root)?.(homeId)).toBeUndefined()
  const note = { text: 'From the project lender' }
  home.ctx.oplog.write(scope, 'note', 'lent', note)

  await expect(laptop.ctx.oplogSync.sync(homeId, [scope])).resolves.toMatchObject([{ scope, pulled: { applied: 0, refused: 0 } }])
  expect(laptop.ctx.oplog.get(scope, 'note', 'lent')).toBeUndefined()

  // Only a computer with a full grant here can lend a project to this one.
  let revoked = false
  linkGrants.set(laptop.ctx.root, nodeId => nodeId === homeId && !revoked
    ? { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], givenAt: Date.now(), givenBy: 'person', completed: 0 } : undefined)
  laptop.ctx.projects.adopt(project, homeId)
  expect(laptop.ctx.projects.lender(project.id)).toBe(homeId)
  expect(markersFrom(laptop.ctx, homeId, scope)).toBe('lender')
  await expect(laptop.ctx.oplogSync.refreshProject(project.id)).resolves.toBe(homeId)
  expect(laptop.ctx.oplog.get(scope, 'note', 'lent')).toEqual(note)

  // Removing that computer's access here leaves the saved lender but takes back its pulls and markers.
  revoked = true
  expect(laptop.ctx.projects.lender(project.id)).toBe(homeId)
  expect(markersFrom(laptop.ctx, homeId, scope)).toBe('author')
  home.ctx.oplog.write(scope, 'note', 'after', { text: 'After the access was removed' })
  await expect(laptop.ctx.oplogSync.refreshProject(project.id)).resolves.toBe(false)
  await expect(laptop.ctx.oplogSync.sync(homeId, [scope])).resolves.toMatchObject([{ scope, pulled: { applied: 0, refused: 0 } }])
  expect(laptop.ctx.oplog.get(scope, 'note', 'after')).toBeUndefined()
})

it.each([false, true])('only applies an exact review request already delivered when its direct link is revoked (%s)', async delivered => {
  const { home, laptop, homeId } = await pair({ manual: true })
  const owner = home.ctx
  const source = laptop.ctx
  for (const { ctx, dataDir } of [home, laptop]) {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Work, { dataDir, reviewSpacingMs: 0 })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
  }
  await owner.plugin(Repair, { everyMs: 0 })
  const project = owner.projects.create({ orgId: owner.orgs.active(), name: 'Review on the owner' })
  owner.projects.setReview(project.id, 'person')
  const scope = 'project:' + project.id
  const task = owner.projects.createTask({ projectId: project.id, name: 'Reviewed delivery', ownerNode: owner.nodes.self().id })
  const delivery = owner.projects.record(task.id, { status: 'Review', result: 'Review artifact',
    reviewRounds: 4, reviewNotice: 'The person needs to review this task.' })
  expect(delivery.ownerNode).toBe(homeId)
  const question = owner.coordinator.ask(delivery, 'Review this again?', { kind: 'review-again', label: 'Review again' })
  source.projects.adopt(project)
  await source.oplogSync.sync(homeId, [scope])
  expect(source.coordinator.messages(project.id).find(row => row.id === question)?.action?.kind).toBe('review-again')
  // Persist the normal action only on the sending side, with automatic sync off.
  source.coordinator.act(project.id, question, { kind: 'person' })
  expect(owner.oplog.get(scope, 'coordination', question)?.reviewAgainCarry).toBeUndefined()
  const pending = source.oplog.since(scope, owner.oplog.vector(scope))
  expect(pending).toContainEqual(expect.objectContaining({ field: 'reviewAgainCarry', entityId: question, value: true, signature: expect.any(String) }))

  const remote = home.remote!
  const devices = remote.status().devices
  expect(devices).toHaveLength(1)
  const grant = linkGrants.get(owner.root)?.(source.nodes.self().id)!
  expect(linkCall(owner, grant, 'oplog.apply', [scope, pending]).allowed).toBe(true)
  const scoped = { ...grant, projects: [project.id], may: ['see state', 'assign tasks'] as typeof grant.may }
  expect(linkCall(owner, scoped, 'coordination.act', [project.id, question]).allowed).toBe(true)
  expect(linkCall(owner, scoped, 'oplog.apply', [scope, pending]).allowed).toBe(false)
  if (delivered) {
    await source.nodes.call(homeId, 'oplog.apply', [scope, pending], BY_ITSELF)
    expect(owner.oplog.get(scope, 'coordination', question)?.reviewAgainCarry).toBe(true)
  }
  remote.revoke(devices[0]!.id)
  expect(linkGrants.get(owner.root)?.(source.nodes.self().id)).toBeUndefined()
  await expect(source.nodes.call(homeId, 'oplog.apply', [scope, pending], BY_ITSELF)).rejects.toThrow()
  const review = vi.spyOn(owner.repair, 'reviewAgain')
  await owner.repair.pass()
  expect(review).toHaveBeenCalledTimes(delivered ? 1 : 0)
  expect(owner.projects.task(task.id)?.reviewRounds).toBe(delivered ? undefined : 4)
  const result = owner.oplog.get(scope, 'coordination', question)
  expect(result?.reviewAgainCarry).toBe(delivered ? true : undefined)
  expect(result?.carried).toBe(delivered ? true : undefined)
})

it('catching up an offline laptop after 40 days sends current values and keeps unacknowledged history on the source', async () => {
  const { home, laptop, homeId } = await pair()
  const source = home.ctx.oplog
  const target = laptop.ctx.oplog
  const scope = 'global'
  const now = Date.now()
  const day = 24 * 60 * 60_000
  const writeDaysAgo = (days: number, text: string | null) => {
    vi.setSystemTime(now - days * day)
    try { return source.write(scope, 'note', 'shared', { text })[0]! }
    finally { vi.useRealTimers() }
  }
  const original = writeDaysAgo(41, 'First value')
  await laptop.ctx.oplogSync.sync(homeId)
  expect(target.get(scope, 'note', 'shared')).toEqual({ text: 'First value' })

  await home.remote!.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state !== 'online')
  const intermediate = writeDaysAgo(39, 'Old offline change')
  const current = writeDaysAgo(38, null)
  expect(await source.compact(now)).toBe(1)
  expect(source.since(scope, {})).toEqual(expect.arrayContaining([intermediate, current]))
  expect(source.since(scope, {})).not.toContainEqual(original)
  target.write(scope, 'note', 'other', { text: 'Written while away' })

  await home.remote!.enable()
  laptop.ctx.nodes.wake()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await laptop.ctx.oplogSync.sync(homeId)
  expect(target.get(scope, 'note', 'shared')).toEqual({ text: null })
  // What the laptop never acknowledged stays in the live log and arrives in full.
  expect(target.since(scope, {}).map(op => op.id)).toContain(intermediate.id)
  expect(target.conflicts(scope)).toEqual([])
  expect(source.get(scope, 'note', 'other')).toEqual({ text: 'Written while away' })
  expect(target.vector(scope)).toEqual(source.vector(scope))
  expect(await source.compact(now)).toBeGreaterThanOrEqual(2)

  source.write(scope, 'note', 'shared', { text: 'New incremental change' })
  await laptop.ctx.oplogSync.sync(homeId)
  expect(target.get(scope, 'note', 'shared')).toEqual({ text: 'New incremental change' })
})

it('gives a guest every sequence number after compaction and tells a previous version to update or relink', async () => {
  const home = await machine(false)
  const homeId = home.ctx.nodes.self().id
  const scope = 'global'
  const now = Date.now()
  vi.setSystemTime(now - 40 * 24 * 60 * 60_000)
  try {
    for (const text of ['One', 'Two', 'Three']) home.ctx.oplog.write(scope, 'note', 'shared', { text })
  } finally { vi.useRealTimers() }
  expect(await home.ctx.oplog.compact(now)).toBe(3)
  const guest = 'guest-computer'
  linkGrants.set(home.ctx.root, node => node === guest
    ? { agents: 'all', projects: 'all', may: ['see state'], givenAt: now, givenBy: 'person', completed: 0 } : undefined)
  const handlers = createApi(home.ctx, { local: false, peer: guest, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers

  // A previous version reads without the protocol: an explicit answer, never a batch with holes.
  expect(() => handlers['oplog.since']!(scope, {}, MAX_BATCH)).toThrow(/Update PerkOS Runtime or relink to catch up/)
  expect(() => home.ctx.oplog.sinceForPush(scope, {})).toThrow(OplogCatchUpError)
  expect(handlers['oplog.since']!(scope, home.ctx.oplog.vector(scope), MAX_BATCH)).toEqual([])
  expect(handlers['oplog.vector']!(scope)).toEqual(home.ctx.oplog.vector(scope))

  // A guest that takes checkpoints gets markers without values and the current value with its proof.
  expect(handlers['oplog.vector']!(scope, CHECKPOINT_SYNC, {})).toEqual({ protocol: CHECKPOINT_SYNC, vector: home.ctx.oplog.vector(scope) })
  const batch = handlers['oplog.since']!(scope, {}, MAX_BATCH, CHECKPOINT_SYNC) as { checkpoint: Array<Record<string, unknown>> }
  expect(batch.checkpoint.map(op => op.seq)).toEqual([1, 2, 3])
  expect(batch.checkpoint.slice(0, 2).every(op => op.compacted === true && !('value' in op))).toBe(true)
  expect(batch.checkpoint[2]).toMatchObject({ value: 'Three', signature: expect.any(String) })
  const database = openDatabase(':memory:')
  const reader = new OpLog(database, guest, transactor(database), {
    localKey: () => undefined, links: () => new Map([[homeId, { key: home.ctx.nodes.key!.jwk }]]),
  })
  expect(reader.apply(scope, batch.checkpoint, undefined, undefined, homeId, 'author')).toMatchObject({ applied: 3, refused: 0 })
  expect(reader.vector(scope)).toEqual(home.ctx.oplog.vector(scope))
  expect(reader.get(scope, 'note', 'shared')).toEqual({ text: 'Three' })

  // A guest may not send markers for another author, at a new number or with a real id and other details.
  const forged = [{ ...batch.checkpoint[0], id: 'forged', node: 'another-computer' }, { ...batch.checkpoint[1], seq: 4, at: new Date(0).toISOString() }]
  const answer = handlers['oplog.apply']!(scope, { checkpoint: forged }) as { report: { refusedBy?: Record<string, number> } }
  // The real id is known here already, so its forged copy changes nothing.
  expect(answer.report).toMatchObject({ applied: 0, known: 1, refusedBy: { untrustedMarker: 1 } })
  expect(home.ctx.oplog.vector(scope)).toEqual({ [homeId]: 3 })
})

it('takes a lent project’s catch-up markers only from the computer saved as its lender when it was adopted', async () => {
  const home = await machine(false)
  const now = Date.now()
  const [lender, second, guest, other] = ['lender-computer', 'second-computer', 'guest-computer', 'other-computer']
  // The lender and a second computer have a full grant for a day: not this person's own computers.
  const full = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], until: now + 24 * 60 * 60_000, givenAt: now, givenBy: 'person', completed: 0 } as const
  const limited = { agents: 'all', projects: ['lent'], may: ['see state'], givenAt: now, givenBy: 'person', completed: 0 } as const
  let narrowed = false
  linkGrants.set(home.ctx.root, node => (node === lender && !narrowed) || node === second ? { ...full, may: [...full.may] }
    : node === guest || node === lender ? { ...limited, projects: [...limited.projects], may: [...limited.may] } : undefined)
  const api = (peer?: string) => createApi(home.ctx, {
    local: peer === undefined, ...(peer === undefined ? {} : { peer }), pickFolder: async () => undefined, openExternal: async () => undefined,
  }).handlers

  // Adoption saves the computer that asked as the lender, never a lender named in the request, and keeps it.
  api(lender)['projects.adopt']!({ id: 'lent', name: 'Lent project', lender: 'named-in-the-request' })
  expect(home.ctx.projects.lender('lent')).toBe(lender)
  api(second)['projects.adopt']!({ id: 'lent', name: 'Lent project' })
  expect(home.ctx.projects.lender('lent')).toBe(lender)
  // A guest cannot ask for an adoption at all, and the window records no lender.
  expect(linkCall(home.ctx, linkGrants.get(home.ctx.root)!(guest)!, 'projects.adopt', [{ id: 'lent', name: 'Lent project' }]).allowed).toBe(false)
  api()['projects.adopt']!({ id: 'here', name: 'Adopted here', lender })
  expect(home.ctx.projects.lender('here')).toBeUndefined()
  // It is kept on this computer only, never in the shared log.
  const saved = JSON.parse(await fs.readFile(join(home.dataDir, 'projects.json'), 'utf8')) as Array<{ id: string; lender?: string }>
  expect(saved.find(project => project.id === 'lent')?.lender).toBe(lender)
  expect(JSON.stringify(home.ctx.oplog.list('project:lent', 'project'))).not.toContain(lender)
  expect(home.ctx.projects.project('lent')).not.toHaveProperty('lender')

  const marker = (scope: string, seq: number, id = `${scope}-${other}-${seq}`) => ({
    id, scope, node: other, seq, lamport: 100 + seq, entity: 'note', entityId: 'shared', field: 'text', base: null, at: new Date(now).toISOString(), compacted: true,
  })
  // The lender may vouch for its other computer's compacted changes.
  const lent = 'project:lent'
  expect((api(lender)['oplog.apply']!(lent, { checkpoint: [marker(lent, 1)] }) as { report: ApplyReport }).report).toMatchObject({ applied: 1 })
  expect(home.ctx.oplog.vector(lent)[other]).toBe(1)
  // A guest, or another computer that did not lend the project, may not.
  for (const peer of [guest, second]) {
    const { report } = api(peer)['oplog.apply']!(lent, { checkpoint: [marker(lent, 2)] }) as { report: ApplyReport }
    expect(report).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 1 } })
  }
  // Nor may anyone but this person's own computers in the global scope or a project with no saved lender.
  const own = home.ctx.projects.create({ orgId: home.ctx.orgs.defaultOrg().id, name: 'Made here' })
  for (const scope of ['global', `project:${own.id}`]) {
    const { report } = api(lender)['oplog.apply']!(scope, { checkpoint: [marker(scope, 1)] }) as { report: ApplyReport }
    expect(report).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 1 } })
    expect(untrustedMarkers(report)?.message).toMatch(/Adopt the project again from the computer that lent it/)
  }
  expect(untrustedMarkers({ refusedBy: { unsigned: 1 } })).toBeUndefined()
  expect(markersFrom(home.ctx, lender, lent)).toBe('lender')
  expect(markersFrom(home.ctx, lender, 'global')).toBe('author')
  expect(markersFrom(home.ctx, guest, lent)).toBe('author')

  // A link that asks to adopt a project made here never becomes its lender.
  api(lender)['projects.adopt']!({ id: own.id, name: 'Made here' })
  expect(home.ctx.projects.lender(own.id)).toBeUndefined()
  // Once the lender's grant is narrowed to a limited one, its markers are refused.
  narrowed = true
  const { report } = api(lender)['oplog.apply']!(lent, { checkpoint: [marker(lent, 2)] }) as { report: ApplyReport }
  expect(report).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 1 } })
  expect(markersFrom(home.ctx, lender, lent)).toBe('author')
  expect(home.ctx.oplog.vector(lent)[other]).toBe(1)
})

it('pushes compacted state if the accepting computer lost its copy', async () => {
  const { home, laptop, homeId } = await pair()
  const source = laptop.ctx.oplog
  const target = home.ctx.oplog
  const scope = 'global'
  const now = Date.now()
  vi.setSystemTime(now - 40 * 24 * 60 * 60_000)
  try {
    source.write(scope, 'note', 'shared', { text: 'First value' })
    source.write(scope, 'note', 'shared', { text: 'Current value' })
  } finally { vi.useRealTimers() }
  await laptop.ctx.oplogSync.sync(homeId)
  expect(await source.compact(now)).toBeGreaterThanOrEqual(2)
  expect(source.since(scope, {})).toEqual([])
  target.forget(scope)

  const reports = await laptop.ctx.oplogSync.sync(homeId)
  expect(reports[0]?.pushed).toMatchObject({ applied: 2, refused: 0, conflicts: 0 })
  expect(target.get(scope, 'note', 'shared')).toEqual({ text: 'Current value' })
  expect(target.vector(scope)).toEqual(source.vector(scope))
})

// PERKOS_SYNC_BENCHMARK=1 npm test -- tests/oplog-sync.test.ts -t 'measures loopback' --disableConsoleIntercept
it.runIf(process.env.PERKOS_SYNC_BENCHMARK === '1')('measures loopback oplog sync with unrestricted and scoped reads', async () => {
  const home = await machine(true)
  const remote = home.remote!
  const hostId = home.ctx.nodes.self().id
  const project = home.ctx.projects.create({ orgId: home.ctx.orgs.defaultOrg().id, name: 'Benchmark project' })
  const scope = 'project:' + project.id
  const peers: Machine[] = []
  let tick = 0

  for (const links of [1, 4]) {
    while (peers.length < links) {
      const peer = await machine(false)
      peer.ctx.projects.adopt(project)
      // The read-only link from the host carries changes here only while the host has a full grant on this peer.
      linkGrants.set(peer.ctx.root, nodeId => nodeId === hostId
        ? { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], givenAt: Date.now(), givenBy: 'person', completed: 0 } : undefined)
      // Keep scheduled passes from competing with the explicit syncs for operations.
      const syncService = peer.ctx.oplogSync as unknown as { schedule: () => void }
      vi.spyOn(syncService, 'schedule').mockImplementation(() => {})
      await linkComputers(peer.ctx.nodes, remote)
      peers.push(peer)
    }
    const sync = () => Promise.all(peers.map(peer => peer.ctx.oplogSync.sync(hostId, [scope])))
    const samples: Record<'baseline' | 'filtered', number[]> = { baseline: [], filtered: [] }
    // Both grants are read-only and deliver the same project and one operation per peer.
    // Reverse the order for the second pair of blocks to reduce drift.
    for (const mode of ['baseline', 'filtered', 'filtered', 'baseline'] as const) {
      const projects = mode === 'baseline' ? 'all' : [project.id]
      for (const device of remote.status().devices) {
        remote.setLinkPermission(device.id, { agents: 'all', projects, may: ['see state'] })
      }
      await until(() => peers.every(peer => {
        const share = peer.ctx.nodes.sharingFrom(hostId)
        return share?.syncWrites === false && (projects === 'all' ? share.projects === 'all'
          : Array.isArray(share.projects) && share.projects.length === 1 && share.projects[0] === project.id)
      }))
      await sync()
      for (let i = 0; i < 60; i++) {
        home.ctx.oplog.write(scope, 'bench', 'row', { tick: ++tick })
        const start = performance.now()
        const reports = await sync()
        const elapsed = performance.now() - start
        expect(reports.map(report => report.map(({ pulled, pushed }) => [pulled.applied, pushed.applied])))
          .toEqual(peers.map(() => [[1, 0]]))
        if (i >= 10) samples[mode].push(elapsed)
      }
    }

    const summarize = (times: number[]) => {
      times.sort((a, b) => a - b)
      const percentile = (p: number) => times[Math.ceil(times.length * p) - 1]!
      return { samples: times.length, p10: percentile(0.1), median: (percentile(0.5) + times[times.length / 2]!) / 2, p90: percentile(0.9) }
    }
    const baseline = summarize(samples.baseline)
    const filtered = summarize(samples.filtered)
    console.log(JSON.stringify({ links, unit: 'ms', baseline, filtered, medianAdded: filtered.median - baseline.median }))
  }
}, 30_000)

it('shares roster, listings and project data within the grant, then replaces the receiver’s previous view', async () => {
  const { home, laptop, homeId } = await pair()
  const { ctx: sharing } = home
  const remote = home.remote!
  for (const { ctx, dataDir } of [home, laptop]) {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Work, { dataDir })
    await ctx.plugin(Roster)
  }
  await sharing.plugin(Home)
  await sharing.plugin(ProjectChat)
  await sharing.plugin(Knowledge, { dir: join(home.dataDir, 'knowledge') })
  const addAgent = (name: string) => sharing.bots.create({ name, role: 'builder', runtime: 'builtin', model: '', instructions: '' })
  const visible = addAgent('Shared agent')
  const privateAgent = addAgent('Private agent')
  const orgId = sharing.orgs.defaultOrg().id
  const project = sharing.projects.create({ orgId, name: 'Shared project' })
  const hidden = sharing.projects.create({ orgId, name: 'Private project' })
  const task = sharing.projects.createTask({ projectId: project.id, name: 'Visible task', agentId: visible.id })
  const hiddenTask = sharing.projects.createTask({ projectId: project.id, name: 'Private assignment', agentId: privateAgent.id })
  const work = [task, hiddenTask].map(each => ({
    taskId: each.id, projectId: each.projectId, agentId: each.agentId!, state: 'working' as const, text: each.name,
  }))
  vi.spyOn(sharing.work, 'states').mockReturnValue(work)
  const scope = (id: string) => `project:${id}`
  const call = (method: string, ...args: unknown[]) => laptop.ctx.nodes.call(homeId, method, args, AT_THE_WINDOW)
  const roster = () => laptop.ctx.roster.list().find(node => node.nodeId === homeId)?.agents.map(agent => agent.id)
  const heard: CoreEvent[] = []
  laptop.ctx.on('nodes/event', (nodeId, event) => { if (nodeId === homeId) heard.push(event) })
  await sharing.roster.announce()
  await laptop.ctx.oplogSync.sync(homeId)
  expect(roster()).toEqual(expect.arrayContaining([visible.id, privateAgent.id]))
  await expect(call('bots.list')).resolves.toEqual(sharing.bots.list())
  await expect(call('projects.list')).resolves.toHaveLength(2)
  const deviceId = remote.status().devices[0]!.id
  remote.setLinkPermission(deviceId, { agents: [visible.id], projects: [project.id], may: LINK_ACTIONS })
  await until(() => roster()?.length === 1)
  expect(roster()).toEqual([visible.id])
  await expect(call('bots.list')).resolves.toEqual([visible])
  await expect(call('projects.list')).resolves.toMatchObject([{ id: project.id }])
  await expect(call('projects.overview')).resolves.toMatchObject([{ projectId: project.id }])
  await expect(call('oplog.since', 'global', {})).resolves.toEqual([])
  await expect(call('tasks.list', project.id)).resolves.toMatchObject([{ id: task.id }])
  await expect(call('tasks.work')).resolves.toEqual([work[0]])
  await expect(call('chats.history', privateAgent.id)).rejects.toThrow('not allowed')
  await expect(call('tasks.list', hidden.id)).rejects.toThrow('not allowed')
  await expect(call('projects.chat.history', hidden.id, visible.id)).rejects.toThrow('not allowed')
  await expect(call('projects.chat.history', project.id, visible.id)).resolves.toEqual([])
  await expect(call('oplog.since', scope(hidden.id), {})).rejects.toThrow('not allowed')
  await expect(call('knowledge.sync.entries', scope(hidden.id))).rejects.toThrow('not allowed')
  await expect(call('knowledge.sync.read', scope(hidden.id), [])).rejects.toThrow('not allowed')
  const note = sharing.knowledge.write(scope(project.id), { title: 'Shared note', body: 'Visible here.' })
  await expect(call('knowledge.sync.entries', scope(project.id))).resolves.toMatchObject([{ id: note.id }])
  await expect(call('knowledge.scopes')).resolves.toMatchObject([{ id: scope(project.id) }])
  await until(() => [...laptop.ctx.nodes.boardSnapshots()].some(({ event }) => event.projectId === project.id))
  expect([...laptop.ctx.nodes.boardSnapshots()].map(({ event }) => event.projectId)).toEqual([project.id])

  heard.length = 0
  sharing.emit('work/changed', work, true)
  for (const id of [hidden.id, project.id]) {
    const board = sharing.projects.publishedBoard(id)
    sharing.emit('tasks/published', { type: 'tasks/delta', projectId: id, version: 1, revision: 2, added: [], removed: [], changed: [] }, board)
    sharing.emit('turn/event', { type: 'turn/start', botId: visible.id, chatId: projectChatId(id, visible.id), turnId: 'turn', source: 'test' })
    sharing.emit('knowledge/changed', scope(id))
  }
  await call('bots.list') // Wait for the preceding events on the same socket.
  expect(heard.filter(event => event.type === 'tasks')).toMatchObject([{ projectId: project.id }])
  expect(heard.filter(event => event.type === 'turn/start')).toMatchObject([{ chatId: projectChatId(project.id, visible.id) }])
  expect(heard.filter(event => event.type === 'work')).toEqual([{ type: 'work', work: [work[0]], assignmentsChanged: true }])
  expect(heard.filter(event => event.type === 'knowledge')).toEqual([{ type: 'knowledge', scopeId: scope(project.id) }])

  remote.endLinkPermission(deviceId)
  await until(() => roster()?.length === 0)
  expect(laptop.ctx.nodes.knownBots(homeId)).toEqual([])
  expect([...laptop.ctx.nodes.boardSnapshots()]).toEqual([])
  const initial = (await sharing.log.query({ eventPrefix: 'link.filtered' })).entries
  expect(initial).toContainEqual(expect.objectContaining({
    data: expect.objectContaining({ agentsWithheld: 0, projectsWithheld: 0 }),
  }))

  const newcomer = await machine(false)
  const applyGrant = sharing.on('remote/changed', status => {
    const device = status.devices.find(item => item.id !== deviceId)
    if (device === undefined) return
    applyGrant()
    remote.setLinkPermission(device.id, { agents: [visible.id], projects: [project.id], may: LINK_ACTIONS })
  })
  await linkComputers(newcomer.ctx.nodes, remote)
  await until(() => newcomer.ctx.nodes.sharingFrom(homeId)?.roster?.agents.length === 1)
  expect(newcomer.ctx.nodes.sharingFrom(homeId)?.roster?.agents.map(agent => agent.id)).toEqual([visible.id])
  await expect(newcomer.ctx.nodes.call(homeId, 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual([visible])
  await newcomer.ctx.oplogSync.sync(homeId)
  expect(newcomer.ctx.oplog.get('global', 'node', homeId)).toBeUndefined()
  await vi.waitFor(async () => {
    const counts = (await sharing.log.query({ eventPrefix: 'link.filtered' })).entries
    expect(counts).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({
        agentsSent: 1, agentsWithheld: sharing.bots.list().length - 1, projectsSent: 1, projectsWithheld: 1,
        bytes: expect.any(Number), ms: expect.any(Number), complete: true,
      }),
    }))
  })
})

it('sends cached and live relayed boards to a peer without a direct link to the source', async () => {
  const source = await machine(true)
  const relay = await machine(true)
  const project = source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name: 'Remote board' })
  const task = source.ctx.projects.createTask({ projectId: project.id, name: 'Before' })
  const origin = await linkComputers(relay.ctx.nodes, source.remote!)
  await until(() => [...relay.ctx.nodes.boardSnapshots()].some(({ event }) =>
    event.projectId === project.id && event.tasks.some(task => task.name === 'Before')))

  const { token } = legacyComputer(relay.dataDir, 'Recipient', 'recipient')
  const heard: CoreEvent[] = []
  const recipient = new NodeLink(`http://127.0.0.1:${relay.port}`, token, {
    state: () => undefined, reset: () => undefined, unpaired: () => undefined, event: event => heard.push(event),
  })
  const boards = () => heard.filter(event => event.type === 'node/event' && event.nodeId === origin.id
    && event.event.type === 'tasks' && event.event.projectId === project.id)
  const expected = () => ({ type: 'node/event', nodeId: origin.id, event: source.ctx.projects.publishedBoard(project.id) })
  recipient.start()
  try {
    await vi.waitFor(() => expect(boards()).toEqual([expected()]))
    const before = boards()[0]
    source.ctx.projects.updateTask(task.id, { name: 'After' })
    await vi.waitFor(() => {
      expect(source.ctx.projects.publishedBoard(project.id).tasks[0]?.name).toBe('After')
      expect(boards()).toEqual([before, expected()])
    })
  } finally {
    recipient.stop()
  }
})

it('withholds global history when the sharing computer initiates a sync on a reciprocal link', async () => {
  const sender = await machine(true)
  const receiver = await machine(true)
  const link = async (from: Machine, to: Machine) => {
    const node = await linkComputers(from.ctx.nodes, to.remote!)
    await until(() => from.ctx.nodes.sharingFrom(node.id)?.syncWrites === true)
    return node.id
  }
  const receiverId = await link(sender, receiver)
  const senderId = await link(receiver, sender)
  sender.remote!.setLinkPermission(sender.remote!.status().devices[0]!.id, {
    agents: 'all', projects: [], may: LINK_ACTIONS,
  })
  await until(() => receiver.ctx.nodes.sharingFrom(senderId)?.syncWrites === false)
  sender.ctx.oplog.write('global', 'note', 'private', { text: 'Private global note' })
  await expect(sender.ctx.oplogSync.sync(receiverId)).resolves.toEqual([])
  expect(receiver.ctx.oplog.get('global', 'note', 'private')).toBeUndefined()
})

describe('shared data between two nodes', () => {
  it('passes a change over a third computer with its author’s original proof intact', async () => {
    const relay = await machine(true)
    const author = await machine(false)
    const receiver = await machine(false)
    for (const { ctx } of [relay, author, receiver]) {
      vi.spyOn(ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    }
    const relayId = relay.ctx.nodes.self().id
    for (const { ctx } of [author, receiver]) {
      await linkComputers(ctx.nodes, relay.remote!)
      await until(() => ctx.nodes.onlineIds().includes(relayId))
    }
    const [op] = author.ctx.oplog.write('global', 'note', 'forwarded', { text: 'Written on the original computer' })
    expect(op?.signature).toEqual(expect.any(String))
    expect(receiver.ctx.nodes.list().map(node => node.id)).toEqual([relayId])
    expect(receiver.ctx.oplog.get('global', 'note', 'forwarded')).toBeUndefined()
    await author.ctx.oplogSync.sync(relayId)
    expect(relay.ctx.oplog.since('global', {}).find(each => each.id === op!.id)).toEqual(op)
    await receiver.ctx.oplogSync.sync(relayId)
    expect(receiver.ctx.oplog.get('global', 'note', 'forwarded')).toEqual({ text: 'Written on the original computer' })
    expect(receiver.ctx.oplog.since('global', {}).find(each => each.id === op!.id)).toEqual(op)
  })

  it('distinguishes the writer and relay in a held reach question', async () => {
    const relay = await machine(true)
    const author = await machine(false)
    const receiver = await machine(false)
    for (const { ctx } of [relay, author, receiver]) {
      vi.spyOn(ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    }
    const relayId = relay.ctx.nodes.self().id
    for (const { ctx } of [author, receiver]) {
      await linkComputers(ctx.nodes, relay.remote!)
      await until(() => ctx.nodes.onlineIds().includes(relayId))
    }
    const { confirm } = receiverWindow(receiver)
    const instructions = { instructions: 'Run the project checks.' }
    author.ctx.oplog.write('global', 'bot', 'builder', instructions)
    await author.ctx.oplogSync.sync(relayId)
    await receiver.ctx.oplogSync.sync(relayId)

    await until(() => confirm.mock.calls.length === 1)
    const relayName = receiver.ctx.nodes.list().find(node => node.id === relayId)!.name
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      computer: 'An unlisted computer', kept: true,
      change: { summary: expect.stringContaining(`Received through ${JSON.stringify(relayName)}.`) },
    })
    expect(receiver.ctx.oplog.get('global', 'bot', 'builder')).toBeUndefined()
  })

  it('reports a linked computer in nodes.self after a legacy change and clears it after a signed change', async () => {
    const { home, laptop, homeId } = await pair()
    const { id, name } = laptop.ctx.nodes.self()
    const api = createApi(home.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    const self = api.handlers['nodes.self']!
    expect(self()).toMatchObject({ unsignedComputers: [] })
    const legacy = new OpLog(laptop.ctx.db.database, id, laptop.ctx.db.transaction)
    legacy.write('global', 'note', 'legacy', { text: 'Unsigned' })
    await laptop.ctx.oplogSync.sync(homeId)
    expect(self()).toMatchObject({ unsignedComputers: [{ id, name }] })
    laptop.ctx.oplog.write('global', 'note', 'legacy', { text: 'Signed' })
    await laptop.ctx.oplogSync.sync(homeId)
    expect(self()).toMatchObject({ unsignedComputers: [] })
  })

  it('tells the former owner about a transfer made between the pull and push', async () => {
    const { home, laptop, homeId } = await pair()
    const project = home.ctx.projects.create({ orgId: home.ctx.orgs.active(), name: 'Shared project' })
    laptop.ctx.projects.adopt(project)
    const scope = `project:${project.id}`
    const sync = () => laptop.ctx.oplogSync.sync(homeId, [scope])
    const item = laptop.ctx.projects.createTask({
      projectId: project.id, name: 'Transfer', ownerNode: laptop.ctx.nodes.self().id,
    })
    await sync()
    expect(home.ctx.projects.task(item.id)?.ownerCounter).toBe(1)

    laptop.ctx.projects.record(item.id, { result: 'Written while the transfer was unseen' })
    const loss = vi.fn()
    laptop.ctx.on('task/ownership-lost', loss)
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    let transferred = false
    const spy = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((...args) => {
      if (!transferred && args[1] === 'oplog.apply') {
        transferred = true
        home.ctx.projects.reassign(item.id, { ownerNode: homeId, ownerName: home.ctx.nodes.self().name })
      }
      return call(...args)
    })
    try {
      await expect(sync()).resolves.toMatchObject([{ scope, pushed: { refused: 1, refusedBy: { staleTaskWrite: 1 } } }])
      expect(laptop.ctx.projects.task(item.id)).toMatchObject({ ownerNode: homeId, ownerCounter: 2 })
      expect(loss).toHaveBeenCalledExactlyOnceWith(project.id, item.id)
      expect(home.ctx.projects.task(item.id)?.result).toBeUndefined()
      expect(laptop.ctx.projects.task(item.id)?.result).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses unsigned and wrongly signed pushes naming another computer and accepts its signed change through a relay', async () => {
    const { home, laptop, homeId } = await pair()
    const author = await machine(false)
    vi.spyOn(author.ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    await linkComputers(author.ctx.nodes, home.remote!)
    await until(() => author.ctx.nodes.onlineIds().includes(homeId))
    await author.ctx.oplogSync.sync(homeId)

    const scope = 'global'
    const fields = { text: 'Written by the author' }
    const [op] = author.ctx.oplog.write(scope, 'note', 'authored', fields)
    const before = home.ctx.oplog.vector(scope)
    const unsigned = { ...op, signature: undefined }
    const claims = signedBy(op!.signature, author.ctx.nodes.key!.jwk, OPLOG_PROOF)!
    expect(claims).toHaveProperty('digest', expect.any(String))
    const wronglySigned = { ...op, signature: laptop.ctx.nodes.key!.sign(OPLOG_PROOF, claims, true) }
    // A caller-supplied sender cannot override the identity of the linked computer.
    const push = laptop.ctx.nodes.call(homeId, 'oplog.apply', [scope, [unsigned, wronglySigned], op!.node], BY_ITSELF)
    await expect(push).resolves.toMatchObject({
      report: { applied: 0, refused: 2, refusedBy: { unsigned: 1, badSignature: 1 } }, vector: before,
    })
    expect(home.ctx.oplog.get(scope, 'note', 'authored')).toBeUndefined()

    const signedPush = laptop.ctx.nodes.call(homeId, 'oplog.apply', [scope, [op]], BY_ITSELF)
    await expect(signedPush).resolves.toMatchObject({ report: { applied: 1, refused: 0 } })
    expect(home.ctx.oplog.get(scope, 'note', 'authored')).toEqual(fields)
    expect(home.ctx.oplog.since(scope, before)).toEqual([op])
    await expect(laptop.ctx.nodes.call(homeId, 'oplog.apply', [scope, [unsigned, wronglySigned]], BY_ITSELF))
      .resolves.toMatchObject({ report: { applied: 0, known: 2, refused: 0 } })
  })

  it('pushes signed changes past a full page of legacy changes from another computer', async () => {
    const { home: relay, laptop: legacy, homeId: relayId } = await pair()
    const receiver = await machine(true)
    for (const { ctx } of [relay, legacy]) {
      vi.spyOn(ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    }
    const receiverNode = await linkComputers(relay.ctx.nodes, receiver.remote!)
    await until(() => relay.ctx.nodes.onlineIds().includes(receiverNode.id))

    const scope = 'global'
    const old = new OpLog(legacy.ctx.db.database, legacy.ctx.nodes.self().id, legacy.ctx.db.transaction)
    const fields = Object.fromEntries(Array.from({ length: MAX_BATCH }, (_, i) => [`legacy-${i}`, i]))
    const ops = old.write(scope, 'note', 'legacy', fields)
    await expect(legacy.ctx.nodes.call(relayId, 'oplog.apply', [scope, ops], BY_ITSELF))
      .resolves.toMatchObject({ report: { applied: MAX_BATCH, refused: 0 } })
    const [signed] = relay.ctx.oplog.write(scope, 'note', 'signed', { text: 'From the relay' })
    expect(relay.ctx.oplog.since(scope, {})).not.toContainEqual(signed)

    await expect(relay.ctx.oplogSync.sync(receiverNode.id, [scope])).resolves.toMatchObject([
      { scope, pushed: { applied: expect.any(Number), refused: 0 } },
    ])
    expect(receiver.ctx.oplog.since(scope, {}).find(op => op.id === signed!.id)).toEqual(signed)
    expect(receiver.ctx.oplog.get(scope, 'note', 'legacy')).toBeUndefined()
  })

  it('journals moved operations, warnings and failures, and skips an idle pass', async () => {
    const { laptop, home, homeId } = await pair()
    const sync = () => laptop.ctx.oplogSync.sync(homeId)
    const entries = async () => (await laptop.ctx.log.query({ eventPrefix: 'sync.finished' })).entries
    const before = await entries()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const stopTiming = journalPerformance(laptop.ctx.log)
    try {
      await sync()
      expect(await entries()).toEqual(before)
      vi.advanceTimersByTime(MINUTE_MS)
      expect((await laptop.ctx.log.query({ eventPrefix: 'perf.counters' })).entries).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({
          'sync.oplog': expect.objectContaining({ count: 1 }),
          'nodes.call': expect.objectContaining({ count: expect.any(Number) }),
          'NodeLink.call': expect.objectContaining({ count: expect.any(Number) }),
        }),
      }))
    } finally {
      stopTiming()
      vi.useRealTimers()
    }

    const author = await machine(false)
    const [original] = author.ctx.oplog.write('global', 'note', 'known', { text: 'From another computer' })
    const known = { ...original, signature: undefined }
    const unsigned = { ...known, id: 'different-change', seq: original!.seq + 1 }
    const authorId = author.ctx.nodes.self().id
    expect(laptop.ctx.oplog.apply('global', [known], authorId).applied).toBe(1)
    home.ctx.oplog.write('global', 'note', 'shared', { text: 'From home' })
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const remote = vi.spyOn(laptop.ctx.nodes, 'call')
    remote.mockImplementation(async (...args) => {
      if (args[1] === 'oplog.since') return [...(await call(...args) as unknown[]), known, unsigned, {}]
      return call(...args)
    })
    try {
      await expect(sync()).resolves.toMatchObject([
        { scope: 'global', pulled: { applied: 1, known: 1, refused: 2, refusedBy: { malformed: 1, unsigned: 1 } } },
      ])
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 1, known: 1,
          refused: 2, refusedBy: { malformed: 1, unsigned: 1 }, failed: false }),
      }))

      await sync()
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 0, known: 1,
          refused: 2, refusedBy: { malformed: 1, unsigned: 1 }, failed: false }),
      }))

      home.ctx.oplog.write('global', 'note', 'later', { text: 'Pulled before the failure' })
      remote.mockImplementation(async (...args) => {
        if (args[1] === 'oplog.vector') throw new Error('link dropped')
        return call(...args)
      })
      await expect(sync()).rejects.toThrow('link dropped')
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 1, failed: true }),
      }))
    } finally {
      remote.mockRestore()
    }
  })

  it('journals handshake measurements and keeps the disconnect reason in each direction', async () => {
    const home = await machine(true)
    const laptop = await machine(false)
    home.ctx.nodes.version = { version: 'home-test' }
    laptop.ctx.nodes.version = { version: 'laptop-test' }
    const node = await linkComputers(laptop.ctx.nodes, home.remote!)
    const log = async (machine: Machine, eventPrefix: string) => (await machine.ctx.log.query({ eventPrefix })).entries
    for (const [machine, direction, version] of [[laptop, 'outgoing', 'home-test'], [home, 'incoming', 'laptop-test']] as const) {
      await vi.waitFor(async () => expect(await log(machine, 'node.online')).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction, version, rttMs: expect.any(Number), clockOffsetMs: expect.any(Number) }),
      })))
    }

    const link = (laptop.ctx.nodes as unknown as { links: Map<string, NodeLink> }).links.get(node.id)!
    const incoming = [...(home.remote as unknown as { sockets: { clients: Set<WebSocket> } }).sockets.clients][0]!
    incoming.emit('error', new Error('socket failed'))
    // Simulate silence followed by an on-time watchdog check.
    const outgoing = link as unknown as { heard: number; watchdog: { _onTimeout: () => void } }
    outgoing.heard = performance.now() - 40_000
    outgoing.watchdog._onTimeout()
    expect(link.open).toBe(false)
    for (const [machine, direction, reason] of [[laptop, 'outgoing', 'silence'], [home, 'incoming', 'socket-error']] as const) {
      await vi.waitFor(async () => expect(await log(machine, 'node.offline')).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction, reason, durationMs: expect.any(Number) }),
      })))
    }
  })

  it.each(['supported', 'older', 'revoked'] as const)('recovers reserved local writes only from a supported own link ($version)', async version => {
    const { home, laptop, homeId } = await pair()
    const sync = laptop.ctx.oplogSync.sync.bind(laptop.ctx.oplogSync)
    vi.spyOn(laptop.ctx.oplogSync, 'sync').mockResolvedValue([])
    const project = home.ctx.projects.create({ orgId: home.ctx.orgs.defaultOrg().id, name: 'Incoming rollback board' })
    laptop.ctx.projects.adopt({ id: project.id, name: project.name })
    const task = home.ctx.projects.createTask({ projectId: project.id, name: 'Keep this task' })
    const scope = `project:${project.id}`
    await sync(homeId)
    const before = 'a'.repeat(40)
    const database = backupDatabase(home.ctx.db.database, home.dataDir, before)
    const [shared] = home.ctx.oplog.write(scope, 'task', task.id, { acceptance: 'Recovered from the caller' })
    await sync(homeId)
    const [local] = home.ctx.oplog.write(scope, 'task', task.id, { name: 'Only on this computer before rollback' })
    const peer = laptop.ctx.nodes.self().id
    expect(home.ctx.nodes.list()).toEqual([])
    await home.remote!.dispose()
    home.remote = undefined
    await home.ctx.fiber.dispose()
    machines.splice(machines.indexOf(home), 1)
    const discarded = join(home.dataDir, 'backups', 'rolled-back-abcd.db')
    await fs.rename(database.file, discarded)
    await fs.copyFile(database.snapshot, database.file)
    await fs.writeFile(database.marker, JSON.stringify({ discarded, before }))

    const restored = await machine(false, home.dataDir, home.port)
    const pending = pendingRollbackFile(home.dataDir)
    const pendingOps = async () => (JSON.parse(await fs.readFile(pending, 'utf8')) as Array<{ ops: unknown[] }>).flatMap(entry => entry.ops)
    expect(await pendingOps()).toEqual([expect.objectContaining({ id: shared!.id }), expect.objectContaining({ id: local!.id })])
    expect(restored.ctx.projects.board(project.id)).toContainEqual(expect.objectContaining({ id: task.id, name: 'Keep this task' }))
    expect(restored.ctx.oplog.get(scope, 'task', task.id)?.acceptance).toBeUndefined()
    const noticed = vi.fn()
    restored.ctx.on('oplog/changed', noticed)
    restored.remote = new RemoteAccess(restored.ctx, { dataDir: restored.dataDir, webRoot: join(restored.dataDir, 'web'), port: restored.port })
    if (version === 'revoked') {
      const device = restored.remote.status().devices[0]!
      restored.remote.setLinkPermission(device.id, { agents: 'all', projects: 'all', may: ['see state'] })
    }
    const call = NodeLink.prototype.call
    const ready = vi.fn()
    const protocol = vi.spyOn(NodeLink.prototype, 'call').mockImplementation(function (this: NodeLink, method, args, ...rest) {
      if (method !== 'nodes.ownedReady') return call.call(this, method, args, ...rest)
      return call.call(this, method, version === 'older' ? [] : args, ...rest).then(result => { ready(); return result })
    })
    try {
      await restored.remote.enable()
      await until(() => restored.remote!.incomingComputers().some(each => each.id === peer && each.online))
      if (version === 'revoked') await until(() => laptop.ctx.nodes.sharingFrom(homeId)?.syncWrites === false)
      else await until(() => ready.mock.calls.length > 0)
      if (version !== 'supported') {
        expect(restored.ctx.nodes.readIncomingRollback(peer)).toBeUndefined()
        expect(await pendingOps()).toEqual([expect.objectContaining({ id: shared!.id }), expect.objectContaining({ id: local!.id })])
        expect(restored.ctx.oplog.get(scope, 'task', task.id)?.acceptance).toBeUndefined()
        return
      }
      await until(() => restored.ctx.oplog.get(scope, 'task', task.id)?.acceptance === 'Recovered from the caller')
      expect(restored.ctx.projects.board(project.id)).toContainEqual(expect.objectContaining({ id: task.id, acceptance: 'Recovered from the caller' }))
      expect(noticed).toHaveBeenCalledWith(scope, expect.any(Array))
      expect(await pendingOps()).toEqual([expect.objectContaining({ id: local!.id })])
    } finally {
      protocol.mockRestore()
    }
  }, 15_000)

  it('rolls back a failed schema upgrade and recovers the changes a peer has', async () => {
    const { laptop, home, homeId } = await pair()
    const sync = laptop.ctx.oplogSync.sync.bind(laptop.ctx.oplogSync)
    // The test controls exactly which writes reach the peer before rollback.
    vi.spyOn(laptop.ctx.oplogSync, 'sync').mockResolvedValue([])
    vi.spyOn(home.ctx.oplogSync, 'sync').mockResolvedValue([])
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Restored board' })
    home.ctx.projects.adopt({ id: project.id, name: project.name })
    const task = laptop.ctx.projects.createTask({ projectId: project.id, name: 'Keep this task' })
    const scope = `project:${project.id}`
    await sync(homeId)
    const before = 'a'.repeat(40)
    const backups = join(laptop.dataDir, 'backups')
    await fs.mkdir(backups)
    await fs.writeFile(join(backups, 'rolled-back-aaaa.db'), '')
    await fs.writeFile(join(backups, 'rolled-back-aaaa.db-wal'), '')
    const database = backupDatabase(laptop.ctx.db.database, laptop.dataDir, before)
    const [shared] = laptop.ctx.oplog.write(scope, 'task', task.id, { acceptance: 'A peer holds this' })
    await sync(homeId)
    const [last] = laptop.ctx.oplog.write(scope, 'task', task.id, { name: 'Written before rollback' })
    await laptop.ctx.fiber.dispose()
    machines.splice(machines.indexOf(laptop), 1)

    const oldSchema = MIGRATIONS.at(-1)!.version
    const temporary = tempDir()
    await fs.mkdir(join(temporary, 'out'))
    await fs.writeFile(join(temporary, 'out', 'version'), 'old build')
    const root = tempDir()
    await fs.mkdir(join(root, 'out'))
    await fs.writeFile(join(root, 'out', 'version'), 'new build')
    // Simulate the new process committing a migration to WAL, then crashing.
    expect(() => execFileSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; BEGIN; CREATE TABLE failed_upgrade (id INTEGER); PRAGMA user_version = ${oldSchema + 1}; COMMIT;');
      process.exit(1);
    `, database.file], { stdio: 'ignore' })).toThrow(expect.objectContaining({ status: 1 }))
    expect(existsSync(database.file + '-wal')).toBe(true)

    const logFile = join(laptop.dataDir, 'update-restart.log')
    let time = 0
    const run = vi.fn().mockReturnValue({ unref: vi.fn() })
    const require = createRequire(import.meta.url)
    await runInNewContext(recoveryScript({ root, temporary, before, port: 4317, logFile, parent: 123, folders: ['out'], database }), {
      require: (name: string) => name === 'node:fs/promises' ? fs : name === 'node:child_process' ? { execFileSync: run, spawn: run } : require(name),
      process: { pid: 456, kill: () => { throw Object.assign(Error('exited'), { code: 'ESRCH' }) } },
      Date: { now: () => time },
      setTimeout: (resolve: () => void, ms: number) => { time += ms; resolve() },
      fetch: async () => { throw Error('offline') },
      AbortSignal, console,
    })
    expect(await fs.readFile(join(root, 'out', 'version'), 'utf8')).toBe('old build')
    expect(run).toHaveBeenCalledWith('git', ['reset', '--hard', before], { cwd: root })
    expect(run).toHaveBeenCalledWith('npm', ['run', 'start'], expect.objectContaining({ detached: true }))
    expect(existsSync(database.file + '-wal')).toBe(false)
    expect(existsSync(database.file + '-shm')).toBe(false)
    const { discarded } = JSON.parse(await fs.readFile(database.marker, 'utf8')) as { discarded: string }
    expect(existsSync(discarded + '-wal')).toBe(true)
    expect(() => openDatabase(discarded)).toThrow(/newer PerkOS Runtime/)

    const deadline = new AbortController()
    const timeout = AbortSignal.timeout
    const call = Nodes.prototype.call
    const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 10_000 ? deadline.signal : timeout(ms))
    const link = vi.spyOn(Nodes.prototype, 'call').mockImplementation(async function (this: Nodes, ...args) {
      const result = await call.apply(this, args)
      // The read is already in flight when the startup deadline expires.
      if (args[1] === 'oplog.since' && args[2][0] === scope) deadline.abort()
      return result
    })
    const restored = await machine(false, laptop.dataDir).finally(() => {
      link.mockRestore()
      clock.mockRestore()
    })
    expect(deadline.signal.aborted).toBe(true)
    expect(restored.ctx.db.database.prepare('PRAGMA user_version').get()).toEqual({ user_version: oldSchema })
    expect(restored.ctx.projects.board(project.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: task.id, name: 'Keep this task', acceptance: 'A peer holds this' }),
    ]))
    expect(existsSync(database.marker)).toBe(false)
    expect(readdirSync(backups).filter(name => name.endsWith('.db')).sort()).toEqual([basename(database.snapshot), basename(discarded)])
    expect(existsSync(join(backups, 'rolled-back-aaaa.db-wal'))).toBe(false)
    const pendingFile = pendingRollbackFile(laptop.dataDir)
    const pending = JSON.parse(await fs.readFile(pendingFile, 'utf8')) as unknown
    expect(pending).toEqual([expect.objectContaining({
      peers: [homeId], ops: [expect.objectContaining({ id: last?.id, seq: last?.seq })],
    })])
    expect((await restored.ctx.log.query({ eventPrefix: UPDATE_RESTORED })).entries.reverse()).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ lost: 0, pending: 1 }) }),
    ])

    const [next] = restored.ctx.oplog.write(scope, 'task', task.id, { name: 'Edited after rollback' })
    expect(next?.seq).toBe((last?.seq ?? 0) + 1)
    const since = restored.ctx.oplog.since(scope, { [restored.ctx.nodes.self().id]: (shared?.seq ?? 1) - 1 })
    expect(since.find(op => op.id === shared?.id)?.value).toBe('A peer holds this')
    expect(since.find(op => op.id === last?.id)).toBeUndefined()
    await restored.ctx.plugin(Health, { dataDir: restored.dataDir, everyMs: 0 })
    expect((await restored.ctx.health.report()).updateRollback?.text).toContain('pending recovery')
  }, 15_000)

  it.each([
    { description: 'most recent rolled-back copy', pending: false, kept: 'c' },
    { description: 'older rolled-back copy needed for recovery', pending: true, kept: 'a' },
  ])('keeps the current snapshot and the $description, and preserves the board', async ({ pending, kept }) => {
    const node = await machine(false)
    node.ctx.oplog.write('global', 'task', 'kept', { name: 'On the board' })
    const backups = join(node.dataDir, 'backups')
    backupDatabase(node.ctx.db.database, node.dataDir, 'a'.repeat(40))
    for (const [index, digit] of ['a', 'b', 'c'].entries()) {
      const copy = join(backups, `rolled-back-${digit.repeat(8)}.db`)
      await fs.writeFile(copy, '')
      await fs.writeFile(copy + '-wal', '')
      await fs.utimes(copy, index + 1, index + 1)
    }
    const rollbackName = `rolled-back-${kept.repeat(8)}.db`
    if (pending) await fs.writeFile(restoreMarker(node.dataDir), JSON.stringify({ discarded: join(backups, rollbackName) }))
    const latest = backupDatabase(node.ctx.db.database, node.dataDir, 'd'.repeat(40))
    expect(readdirSync(backups).sort()).toEqual([basename(latest.snapshot), rollbackName, rollbackName + '-wal'])
    const snapshot = openDatabase(latest.snapshot)
    try {
      expect(snapshot.prepare("SELECT value FROM state WHERE entity_id = 'kept'").get()).toEqual({ value: '"On the board"' })
    } finally { snapshot.close() }
  })
  it('syncs the global scope and shared projects both ways, never a project only one node has', async () => {
    const { laptop, home, homeId } = await pair()
    const orgId = laptop.ctx.orgs.defaultOrg().id
    const shared = laptop.ctx.projects.create({ orgId, name: 'Cafe site' })
    const privateOne = laptop.ctx.projects.create({ orgId, name: 'Only here' })
    home.ctx.projects.adopt({ id: shared.id, name: 'Cafe site' })
    laptop.ctx.oplog.write('global', 'person', 'ana', { name: 'Ana', role: 'Kitchen' })
    home.ctx.oplog.write(`project:${shared.id}`, 'task', 't1', { name: 'Price the menu', status: 'Backlog' })
    laptop.ctx.oplog.write(`project:${privateOne.id}`, 'task', 't2', { name: 'Not for the home node' })

    const reports = await laptop.ctx.oplogSync.sync(homeId)
    expect(reports.map(report => report.scope).sort()).toEqual(['global', `project:${shared.id}`].sort())
    expect(home.ctx.oplog.get('global', 'person', 'ana')).toEqual({ name: 'Ana', role: 'Kitchen' })
    expect(laptop.ctx.oplog.get(`project:${shared.id}`, 'task', 't1')).toEqual({ name: 'Price the menu', status: 'Backlog', allocation: 'TASK-1', code: 'TASK-1', cycleId: `${shared.id}:cycle:1` })
    expect(home.ctx.oplog.scopes()).not.toContain(`project:${privateOne.id}`)
    const quiet = await laptop.ctx.oplogSync.sync(homeId)
    expect(quiet.every(report => report.pulled.applied + report.pushed.applied === 0)).toBe(true)
  })

  it('refreshes a shared project through a live link only after reading the ownership claim', async () => {
    const { laptop, home, homeId } = await pair()
    for (const { ctx } of [laptop, home]) {
      vi.spyOn(ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    }
    const board = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Shared board' })
    home.ctx.projects.adopt({ id: board.id, name: board.name })
    const waiting = laptop.ctx.projects.createTask({ projectId: board.id, name: 'Waiting task', ownerNode: laptop.ctx.nodes.self().id })
    const scope = 'project:' + board.id
    laptop.ctx.oplog.write(scope, 'project', board.id, { routingOrder: [homeId] }, 'window')
    await laptop.ctx.oplogSync.sync(homeId, [scope])
    expect(home.ctx.projects.task(waiting.id)?.ownerNode).toBe(laptop.ctx.nodes.self().id)
    home.ctx.projects.reassign(waiting.id, { ownerNode: homeId, ownerName: 'Home' })

    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const read = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation(async (node, method, args, asking) =>
      method === 'oplog.since' ? [] : call(node, method, args, asking))
    await expect(laptop.ctx.oplogSync.refreshProject(board.id)).resolves.toBeUndefined()
    expect(laptop.ctx.projects.task(waiting.id)?.ownerNode).toBe(laptop.ctx.nodes.self().id)

    read.mockRestore()
    // A link that shares only some agents refuses the project log, unlike a failed call.
    const partial = vi.spyOn(laptop.ctx.nodes, 'sharingFrom').mockReturnValue({ agents: [], projects: 'all' } as unknown as ReturnType<typeof laptop.ctx.nodes.sharingFrom>)
    await expect(laptop.ctx.oplogSync.refreshProject(board.id)).resolves.toBe(false)
    partial.mockRestore()
    await expect(laptop.ctx.oplogSync.refreshProject(board.id)).resolves.toBe(homeId)
    expect(laptop.ctx.projects.task(waiting.id)).toMatchObject({ status: 'Backlog', ownerNode: homeId })
  })

  it('refreshes a project over a link whose log was compacted, covering the compacted range', async () => {
    const { laptop, home, homeId } = await pair()
    for (const { ctx } of [laptop, home]) {
      vi.spyOn(ctx.oplogSync as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {})
    }
    const board = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Shared board' })
    home.ctx.projects.adopt({ id: board.id, name: board.name })
    const scope = 'project:' + board.id
    await laptop.ctx.oplogSync.sync(homeId, [scope])
    const now = Date.now()
    vi.setSystemTime(now - 40 * 24 * 60 * 60_000)
    try {
      for (const text of ['Draft', 'Final']) home.ctx.oplog.write(scope, 'note', 'plan', { text })
    } finally { vi.useRealTimers() }
    // The laptop had these once, then lost them in a rollback.
    home.ctx.oplog.acknowledge(scope, laptop.ctx.nodes.self().id, home.ctx.oplog.vector(scope))
    expect(await home.ctx.oplog.compact(now)).toBe(2)
    expect(laptop.ctx.oplog.get(scope, 'note', 'plan')).toBeUndefined()

    await expect(laptop.ctx.oplogSync.refreshProject(board.id)).resolves.toBe(homeId)
    expect(laptop.ctx.oplog.get(scope, 'note', 'plan')).toEqual({ text: 'Final' })
    expect(laptop.ctx.oplog.vector(scope)).toEqual(home.ctx.oplog.vector(scope))
  })

  it('keeps a conflict on both nodes when one field changed on each, and settles it from either one', async () => {
    const { laptop, home, homeId } = await pair()
    laptop.ctx.oplog.write('global', 'task', 't1', { status: 'Backlog' })
    await laptop.ctx.oplogSync.sync(homeId)
    laptop.ctx.oplog.write('global', 'task', 't1', { status: 'In progress' })
    home.ctx.oplog.write('global', 'task', 't1', { status: 'Review' })
    const [report] = await laptop.ctx.oplogSync.sync(homeId)
    expect(report?.pulled.conflicts).toBe(1)
    expect(report?.pushed.conflicts).toBe(1)
    const shown = laptop.ctx.oplog.get('global', 'task', 't1')
    expect(home.ctx.oplog.get('global', 'task', 't1')).toEqual(shown)
    const [conflict] = home.ctx.oplog.conflicts('global')
    expect(laptop.ctx.oplog.conflicts('global').map(each => each.id)).toEqual([conflict?.id])

    home.ctx.oplog.resolve('global', conflict?.id ?? '', 'other')
    await laptop.ctx.oplogSync.sync(homeId)
    expect(laptop.ctx.oplog.conflicts('global')).toEqual([])
    expect(laptop.ctx.oplog.get('global', 'task', 't1')).toEqual(home.ctx.oplog.get('global', 'task', 't1'))
  })

  it('syncs by itself when either node changes something', async () => {
    const { laptop, home } = await pair()
    home.ctx.oplog.write('global', 'note', 'n1', { text: 'Written on the home node' })
    await until(() => laptop.ctx.oplog.get('global', 'note', 'n1') !== undefined)
    laptop.ctx.oplog.write('global', 'note', 'n2', { text: 'Written on the laptop' })
    await until(() => home.ctx.oplog.get('global', 'note', 'n2') !== undefined)
    expect(laptop.ctx.oplog.vector('global')).toEqual(home.ctx.oplog.vector('global'))
  })

  it('serves shared data only to linked computers, and only for scopes this computer shares', async () => {
    const home = await machine(false)
    const phone = createApi(home.ctx, { local: false, pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(() => phone.handlers['oplog.vector']?.('global')).toThrow(/Only linked computers/)
    const computer = createApi(home.ctx, { local: false, peer: 'some-node', pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(computer.handlers['oplog.vector']?.('global')).toEqual({})
    expect(() => computer.handlers['oplog.apply']?.('project:not-here', [])).toThrow(/does not share/)
    expect(() => computer.handlers['oplog.since']?.('../etc', {})).toThrow(/does not share/)
  })
})
