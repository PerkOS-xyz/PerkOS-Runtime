import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { LINK_END_MS, verifiesEnd } from '../src/main/core/link-ended'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { borrowedSeatId } from '../src/main/plugins/lending/borrower'
import { verifiesLendingJournal } from '../src/main/plugins/lending/journal'
import { LendingSandbox } from '../src/main/plugins/lending/sandbox'
import { RemoteAccess } from '../src/main/remote'
import { estimateLendingCost } from '../src/renderer/src/settings/lending-estimate'
import { LENDING_ACTIONS, type LendingAudit, type LendingGrantDraft, type LendingReconciliation } from '../src/shared/contract'
import { nodeFingerprint } from '../src/shared/key'
import { freePort } from './free-port'
import { approvePending } from './link-fixture'
import { sharedData, testCheckout } from './shared-data'

const git = (folder: string, ...args: string[]) =>
  execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' }).trim()

async function profile(dataDir: string, port: number, name: string) {
  const ctx = new Context()
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0,
    github: async () => { throw new Error('No external provider in this fixture.') } })
  ctx.work.setBuilderLimit(3)
  const remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
  const audit = join(dataDir, 'lending-audit-export.json')
  let imported: string | undefined
  const api = createApi(ctx, {
    local: true, remote, pickFolder: async () => undefined, openExternal: async () => {},
    saveAudit: async (_name, body) => { writeFileSync(audit, body); return true },
    openLendingAudit: async () => imported === undefined ? undefined : JSON.parse(readFileSync(imported, 'utf8')),
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    api.dispose()
    await remote.dispose()
    await ctx.fiber.dispose()
  }
  onTestFinished(close)
  await remote.setReach('local')
  await remote.enable()
  await vi.waitFor(() => expect(ctx.get('lendingBorrower')).toBeDefined())
  // Keep the real borrower polls and shorten the interval in this synthetic fixture.
  ctx.lendingBorrower['options'].pollMs = 60
  const invoke = <M extends keyof typeof api.handlers>(method: M) => api.handlers[method]!
  return { ctx, remote, port, dataDir, name, close, invoke, audit, importFrom: (file: string) => { imported = file } }
}

async function localModel(reported: boolean) {
  let previousReport = false
  let paused = false
  let stopped = false
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-local-model') { res.writeHead(403).end(); return }
    for await (const _chunk of req) { /* Consume the real runner's loopback request. */ }
    res.setHeader('Content-Type', 'application/json')
    if ((!reported && req.url === '/completion') || (reported && previousReport && req.url === '/apply-template')) {
      paused = true
      res.once('close', () => { stopped = true })
      return
    }
    if (req.url === '/apply-template') res.end(JSON.stringify({ prompt: 'Synthetic instruction.' }))
    else if (req.url === '/tokenize') res.end(JSON.stringify({ tokens: [1, 2, 3] }))
    else if (req.url === '/completion') {
      previousReport = true
      res.end(JSON.stringify({ model: 'fixture', tokens_predicted: 4, content: '{"action":"read","path":"feature.txt"}' }))
    } else res.writeHead(404).end()
  })
  const port = await freePort()
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done))
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  return { origin: 'http://127.0.0.1:' + port, paused: () => paused, stopped: () => stopped }
}

async function linkedGrant(modelOrigin: string) {
  const lenderDir = mkdtempSync(join(tmpdir(), 'perkos-revoked-usage-lender-'))
  const borrowerDir = mkdtempSync(join(tmpdir(), 'perkos-revoked-usage-borrower-'))
  let lender = await profile(lenderDir, await freePort(), 'Lender')
  let borrower = await profile(borrowerDir, await freePort(), 'Borrower')
  onTestFinished(async () => {
    await Promise.all([lender.close(), borrower.close()])
    for (const dir of [lenderDir, borrowerDir, lenderDir + '-worktrees', borrowerDir + '-worktrees']) rmSync(dir, { recursive: true, force: true })
  })
  lender.ctx.runtimes.add({
    id: 'builtin',
    async status() {
      return { id: 'builtin', label: 'Fixture', local: true, where: 'loopback', routeClass: 'local',
        state: 'ready', detail: 'Ready', models: ['fixture'], defaultModel: 'fixture', actions: [] }
    },
    async route(modelName) {
      return { id: 'builtin', label: 'Fixture', routeClass: 'local', baseURL: modelOrigin, apiKey: 'synthetic-local-model',
        model: modelName, contextWindow: 256, maxTokens: 20 }
    },
    async *chat() { throw new Error('No ordinary chat in this fixture.') },
  })
  await lender.ctx.runtimes.refresh()
  lender.invoke('remote.saveLendingSeat')(undefined, { name: 'Synthetic guest', role: 'Builder',
    runtime: 'builtin', model: 'fixture', instructions: 'Work only on feature.txt.', pack: [] })
  const guest = lender.remote.lendingSeats.list()[0]!
  const address = 'http://127.0.0.1:' + lender.port
  lender.invoke('remote.inviteForLending')(address)
  const invitation = lender.remote.currentInvitation()!
  const node = await approvePending(borrower.ctx.nodes, lender.remote, await borrower.ctx.nodes.link(address, invitation.code))
  await vi.waitFor(() => expect(borrower.ctx.nodes.list().find(link => link.id === node.id)).toMatchObject({ state: 'online', encrypted: true }))
  const fingerprint = nodeFingerprint(borrower.ctx.nodes.key!.jwk)
  const device = lender.remote.status().devices.find(peer => peer.fingerprint === fingerprint)!
  await vi.waitFor(() => expect(lender.remote.status().devices.find(peer => peer.id === device.id)).toMatchObject({ online: true, encrypted: true }))
  const grantDraft: LendingGrantDraft = {
    seat: { id: guest.id, modelRoute: guest.route!.modelRoute }, may: [...LENDING_ACTIONS],
    limits: { taskLimit: 2, until: Date.now() + 120_000, tokenBudget: 200, minuteBudget: 5, concurrent: 1,
      maxBundleBytes: 100_000, maxPatchBytes: 10_000, maxTaskMinutes: 1 },
    sandbox: { cpus: 1, memoryMiB: 512, diskMiB: 256 }, network: { egress: [] },
    terms: { outputOwner: 'borrower', deletionPromise: 'Remove temporary checkout when the attempt ends.' },
  }
  lender.remote.confirmReachAtWindow = async () => true
  await lender.invoke('remote.issueLendingGrant')(device.id, grantDraft)
  const { grant } = lender.remote.lending.list()[0]!
  await vi.waitFor(() => expect(borrower.remote.lending.list()[0]?.grant).toEqual(grant))
  return { lender, borrower, grant, node,
    async restart() {
      await Promise.all([lender.close(), borrower.close()])
      lender = await profile(lenderDir, lender.port, 'Lender')
      borrower = await profile(borrowerDir, borrower.port, 'Borrower')
      return { lender, borrower }
    },
  }
}

it('compares a confirmed grant revocation through desktop audit exports before any work was assigned', async () => {
  const linked = await linkedGrant('http://127.0.0.1:9')
  const { grant, node } = linked
  let { lender, borrower } = linked
  expect(await borrower.invoke('remote.exportLendingAudit')(grant.id)).toBe(true)
  await borrower.close()

  lender.invoke('remote.endLendingGrant')(grant.id)
  const endedAt = lender.remote.lending.list()[0]?.endedAt
  if (endedAt === undefined) throw new Error('Expected the lender to record revocation.')
  lender.importFrom(borrower.audit)
  expect(await lender.invoke('remote.reconcileLendingAudit')(grant.id)).toEqual({
    state: 'no-activity', matchedReceipts: 0, pendingClaims: 0, divergentClaims: 0,
    observedUsage: { tasks: 0, tokens: 0, minutes: 0 },
  })

  ;({ lender, borrower } = await linked.restart())
  await vi.waitFor(() => expect(borrower.remote.lending.list()[0]?.endedAt).toBe(endedAt))
  ;({ lender, borrower } = await linked.restart())
  for (const peer of [lender, borrower]) {
    expect(await peer.invoke('remote.exportLendingAudit')(grant.id)).toBe(true)
    const copy = JSON.parse(readFileSync(peer.audit, 'utf8')) as LendingAudit
    expect(copy.grantEndProof).toEqual(expect.any(String))
    expect(copy.journal.entries.map(({ event }) => event.kind)).toEqual(['issued', 'ended'])
    expect(copy.receiptHashes).toEqual([])
    expect(copy.revokedUsage).toBeUndefined()
  }
  lender.importFrom(borrower.audit)
  borrower.importFrom(lender.audit)
  const comparison = await lender.invoke('remote.reconcileLendingAudit')(grant.id)
  expect(comparison).toMatchObject({ state: 'no-activity', matchedReceipts: 0, agreedGrantEndAt: endedAt,
    observedUsage: { tasks: 0, tokens: 0, minutes: 0 } })
  expect(await borrower.invoke('remote.reconcileLendingAudit')(grant.id)).toEqual(comparison)

  // Historical export uses the signed observation time after the transport notice would expire.
  const key = lender.ctx.nodes.key!
  const { endProof } = lender.remote.lending.updates(key, grant.holder, grant.id)[0]!
  const late = Date.now() + LINK_END_MS + 1_000
  expect(verifiesEnd(endProof, key.jwk, { from: grant.issuer, to: grant.holder, grant: `lending:${grant.id}`, at: endedAt }, late)).toBe(false)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(late)
  try {
    expect(await borrower.invoke('remote.reconcileLendingAudit')(grant.id)).toEqual(comparison)
  } finally { clock.mockRestore() }

  await vi.waitFor(() => expect(borrower.ctx.nodes.list().find(link => link.id === node.id)).toMatchObject({ state: 'online', encrypted: true }))
  await expect(borrower.ctx.nodes.borrowTask(node.id, grant, 'lend.status', { grantId: grant.id, taskId: 'unused', counter: 0 }))
    .rejects.toThrow('does not allow')
}, 20_000)

it.each([true, false])('reopens both TLS peers with revoked use and counts only exact model usage (reported: %s)', async reported => {
  const model = await localModel(reported)
  const grantsRunning = new Map<string, AbortController>()
  const run = vi.spyOn(LendingSandbox.prototype, 'run').mockImplementation(async function (grant, folder, _deadline, work) {
    if (!/[/]perkos-lending-checkout-[^/]+[/]checkout$/.test(folder)) throw new Error('Unexpected synthetic checkout.')
    const stop = new AbortController()
    grantsRunning.set(grant.id, stop)
    try { return await work({ signal: stop.signal, run: async () => 'Synthetic fixture.' }) as never }
    finally { grantsRunning.delete(grant.id) }
  })
  const cancel = vi.spyOn(LendingSandbox.prototype, 'cancel').mockImplementation(id => {
    grantsRunning.get(id)?.abort(new Error('Synthetic guest stopped by grant revoke.'))
  })
  onTestFinished(() => { run.mockRestore(); cancel.mockRestore() })

  const linked = await linkedGrant(model.origin)
  const { grant, node } = linked
  let { lender, borrower } = linked
  const repo = testCheckout(borrower.dataDir)
  git(repo, 'remote', 'remove', 'origin')
  writeFileSync(join(repo, 'feature.txt'), 'baseline\n')
  git(repo, 'add', 'feature.txt')
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Baseline')
  const project = borrower.ctx.projects.create({ orgId: borrower.ctx.orgs.active(), name: 'Synthetic borrower project' })
  borrower.ctx.projects.setFolder(project.id, repo)
  borrower.ctx.projects.setAccess(project.id, 'full')
  const task = borrower.ctx.projects.createTask({ projectId: project.id, name: 'Synthetic read', prompt: 'Read feature.txt.',
    acceptance: 'Describe the synthetic file.', files: ['feature.txt'] })
  await borrower.invoke('tasks.update')(task.id, { agentId: borrowedSeatId(grant.id), ownerNode: borrower.ctx.nodes.self().id })
  await borrower.invoke('tasks.start')(task.id)
  await vi.waitFor(() => {
    expect(model.paused()).toBe(true)
    expect(borrower.remote.lending.journal(grant.id).entries.some(({ event }) =>
      event.kind === 'started' && event.task.taskId === task.id)).toBe(true)
  }, { timeout: 5000 })
  const stale = borrower.remote.lending.auditTrail(grant.id)

  // The first closure notification cannot reach the borrower, which is offline before revoke.
  await borrower.close()
  lender.invoke('remote.endLendingGrant')(grant.id)
  await vi.waitFor(() => {
    expect(model.stopped()).toBe(true)
    expect(lender.remote.lending.journal(grant.id).entries.some(({ event }) =>
      event.kind === 'finished' && event.task.taskId === task.id)).toBe(true)
  })
  const original = lender.remote.lending.auditTrail(grant.id)
  if (reported) {
    expect(original.revokedUsage).toMatchObject({ task: { grantId: grant.id, taskId: task.id, counter: 0 }, tokens: 7 })
    expect(Object.keys(original.revokedUsage!).sort()).toEqual(['bundleHash', 'endedAt', 'minutes', 'signature', 'task', 'tokens'])
  } else expect(original.revokedUsage).toBeUndefined()
  expect(lender.remote.lending.reconcileAudit(grant.id, stale)).toMatchObject({ state: 'pending', pendingClaims: 1 })
  expect(original.summary.acceptedTasks).toBe(0)
  ;({ lender, borrower } = await linked.restart())
  await vi.waitFor(() => expect(borrower.remote.lending.auditTrail(grant.id).revokedUsage).toEqual(original.revokedUsage))
  await vi.waitFor(() => expect(borrower.remote.lending.list()[0]?.endedAt).toEqual(original.summary.access.at))

  const expected = reported
    ? { state: 'matched', matchedReceipts: 0, matchedRevocations: 1, pendingClaims: 0,
      divergentClaims: 0, observedUsage: { tasks: 0, tokens: 7 }, metering: 'agreed' }
    : { state: 'pending', matchedReceipts: 0, pendingClaims: 1, divergentClaims: 0, observedUsage: { tasks: 0, tokens: 0 } }
  const [left, right] = await Promise.all([lender.invoke('remote.exportLendingAudit')(grant.id), borrower.invoke('remote.exportLendingAudit')(grant.id)])
  expect([left, right]).toEqual([true, true])
  const lenderCopy = JSON.parse(readFileSync(lender.audit, 'utf8')) as LendingAudit
  const borrowerCopy = JSON.parse(readFileSync(borrower.audit, 'utf8')) as LendingAudit
  expect(verifiesLendingJournal(lenderCopy.journal, grant, grant.issuer)).toBe(true)
  expect(verifiesLendingJournal(borrowerCopy.journal, grant, grant.holder)).toBe(true)
  lender.importFrom(borrower.audit)
  borrower.importFrom(lender.audit)
  const comparison = await lender.invoke('remote.reconcileLendingAudit')(grant.id) as LendingReconciliation
  expect(comparison).toMatchObject(expected)
  expect(await borrower.invoke('remote.reconcileLendingAudit')(grant.id)).toEqual(comparison)
  expect(estimateLendingCost(comparison, 'USD', '1000', '0', '0.25'))
    .toEqual(reported ? { total: 'USD 0.26' } : undefined)
  if (borrowerCopy.revokedUsage) {
    expect(lender.remote.lending.reconcileAudit(grant.id, { ...borrowerCopy,
      revokedUsage: { ...borrowerCopy.revokedUsage, tokens: borrowerCopy.revokedUsage.tokens + 1 } }))
      .toMatchObject({ state: 'pending', pendingClaims: 1 })
    expect(lender.remote.lending.reconcileAudit(grant.id, { ...stale, revokedUsage: borrowerCopy.revokedUsage }))
      .toMatchObject({ state: 'pending', pendingClaims: 1 })
    expect(lender.remote.lending.reconcileAudit(grant.id, { ...borrowerCopy, revokedUsage: undefined }))
      .toMatchObject({ state: 'pending', pendingClaims: 1 })
  }

  // A new authenticated consumer reconnects, replays the persisted update and cannot reopen task calls.
  const received = vi.fn()
  borrower.ctx.on('lending/received', received)
  await lender.remote.disable()
  await lender.remote.enable()
  await vi.waitFor(() => expect(received).toHaveBeenCalled(), { timeout: 7000 })
  expect(borrower.remote.lending.auditTrail(grant.id).journal.head).toBe(borrowerCopy.journal.head)
  expect(borrower.remote.lending.auditTrail(grant.id).revokedUsage).toEqual(borrowerCopy.revokedUsage)
  const ref = { grantId: grant.id, taskId: task.id, counter: 0 }
  for (const method of ['lend.status', 'lend.result'] as const) {
    await expect(borrower.ctx.nodes.borrowTask(node.id, grant, method, ref)).rejects.toThrow('does not allow')
  }
  expect(run).toHaveBeenCalledOnce()
  console.info(JSON.stringify({ reported, state: comparison.state, proofContainsPatch: false,
    matchedRevocations: reported ? 1 : 0, acceptedTasks: 0, replayPreservedHead: true, accessRejected: true }))
}, 30_000)
