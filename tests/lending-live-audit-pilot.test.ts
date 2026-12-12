import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { borrowedSeatId } from '../src/main/plugins/lending/borrower'
import { lendingReceiptHash, lendingReceipts, verifiesLendingJournal, verifiesLendingReceipt } from '../src/main/plugins/lending/journal'
import { createLendingPatch } from '../src/main/plugins/lending/patch'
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

const useDocker = process.env.PERKOS_LENDING_REAL_DOCKER === '1'
const docker = (...args: string[]) => execFileSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).trim()

function sandboxContainers(dataDir: string): string[] {
  const label = 'com.perkos.lending-sandbox=' + createHash('sha256').update(dataDir).digest('hex')
  return docker('ps', '-aq', '--filter', 'label=' + label).split(/\s+/).filter(Boolean)
}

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
  const auditPath = join(dataDir, 'lending-audit-export.json')
  let importedPath: string | undefined
  const api = createApi(ctx, {
    local: true, remote, pickFolder: async () => undefined, openExternal: async () => {},
    saveAudit: async (_name, content) => { writeFileSync(auditPath, content); return true },
    openLendingAudit: async () => importedPath === undefined ? undefined : JSON.parse(readFileSync(importedPath, 'utf8')),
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
  return { ctx, remote, port, dataDir, name, close, invoke, auditPath,
    compareWith: (path: string) => { importedPath = path } }
}

async function localModel() {
  let attempt = 0
  let turns = 0
  let enteredThird = false
  let stopped = false
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-local-model') {
      res.writeHead(403).end()
      return
    }
    for await (const _chunk of req) { /* Consume the request from the real runner. */ }
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/apply-template') {
      if (attempt === 3 && turns === 1) {
        enteredThird = true
        res.once('close', () => { stopped = true })
        return
      }
      res.end(JSON.stringify({ prompt: 'Synthetic instruction.' }))
    } else if (req.url === '/tokenize') {
      res.end(JSON.stringify({ tokens: [1, 2, 3] }))
    } else if (req.url === '/completion') {
      const action = turns++ === 0
        ? { action: 'write', path: 'feature.txt', content: attempt === 1 ? 'first draft\n' : 'accepted retry\n' }
        : { action: 'done' }
      res.end(JSON.stringify({ model: 'fixture', tokens_predicted: 4, content: JSON.stringify(action) }))
    } else res.writeHead(404).end()
  })
  const port = await freePort()
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done))
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  return {
    origin: 'http://127.0.0.1:' + port,
    next: () => { attempt++; turns = 0 },
    enteredThird: () => enteredThird,
    stopped: () => stopped,
  }
}

it('retries the same signed returned card over pinned TLS and refuses a third run after revocation', async () => {
  if (useDocker) {
    expect(process.platform).toBe('linux')
    expect(docker('info', '--format', '{{.OSType}}')).toBe('linux')
  }
  const model = await localModel()
  const run = vi.spyOn(LendingSandbox.prototype, 'run')
  const cancel = vi.spyOn(LendingSandbox.prototype, 'cancel')
  onTestFinished(() => { run.mockRestore(); cancel.mockRestore() })
  if (!useDocker) {
    const grantsRunning = new Map<string, AbortController>()
    run.mockImplementation(async function (grant, folder, _deadline, work, capture) {
      if (!/[/]perkos-lending-checkout-[^/]+[/]checkout$/.test(folder) || !capture) throw new Error('Unexpected synthetic checkout.')
      const stop = new AbortController()
      grantsRunning.set(grant.id, stop)
      try {
        await work({ signal: stop.signal, async run(argv, input) {
          if (argv[0] !== '/usr/local/bin/node' || argv[3] !== '--' || argv[4] !== 'feature.txt' || typeof input !== 'string') {
            throw new Error('Unexpected synthetic guest command.')
          }
          writeFileSync(resolve(folder, 'feature.txt'), input)
          return ''
        } })
        git(folder, 'add', 'feature.txt')
        git(folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic patch')
        capture.collect(await createLendingPatch(folder, capture.base, grant.limits.maxPatchBytes))
        return undefined as never
      } finally { grantsRunning.delete(grant.id) }
    })
    cancel.mockImplementation(id => {
      grantsRunning.get(id)?.abort(new Error('Synthetic guest stopped by grant revoke.'))
    })
  }

  const lenderDir = mkdtempSync(join(tmpdir(), 'perkos-lending-audit-lender-'))
  const borrowerDir = mkdtempSync(join(tmpdir(), 'perkos-lending-audit-borrower-'))
  const lender = await profile(lenderDir, await freePort(), 'Lender')
  let borrower = await profile(borrowerDir, await freePort(), 'Borrower')
  const cleanup = () => {
    for (const dir of [lenderDir, borrowerDir, lenderDir + '-worktrees', borrowerDir + '-worktrees']) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  onTestFinished(async () => {
    await Promise.all([lender.close(), borrower.close()])
    cleanup()
  })
  lender.ctx.runtimes.add({
    id: 'builtin',
    async status() {
      return { id: 'builtin', label: 'Fixture', local: true, where: 'loopback', routeClass: 'local',
        state: 'ready', detail: 'Ready', models: ['fixture'], defaultModel: 'fixture', actions: [] }
    },
    async route(modelName) {
      expect(modelName).toBe('fixture')
      return { id: 'builtin', label: 'Fixture', routeClass: 'local', baseURL: model.origin, apiKey: 'synthetic-local-model',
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
  expect(invitation.permission).toMatchObject({ agents: [], projects: [], may: [] })
  const node = await approvePending(borrower.ctx.nodes, lender.remote, await borrower.ctx.nodes.link(address, invitation.code))
  await vi.waitFor(() => expect(borrower.ctx.nodes.list().find(link => link.id === node.id))
    .toMatchObject({ state: 'online', encrypted: true }))
  const device = lender.remote.status().devices.find(peer => peer.fingerprint === nodeFingerprint(borrower.ctx.nodes.key!.jwk))!
  await vi.waitFor(() => expect(lender.remote.status().devices.find(peer => peer.id === device.id))
    .toMatchObject({ online: true, encrypted: true }))
  const grantDraft: LendingGrantDraft = {
    seat: { id: guest.id, modelRoute: guest.route!.modelRoute }, may: [...LENDING_ACTIONS],
    limits: { taskLimit: 3, until: Date.now() + 120_000, tokenBudget: 200, minuteBudget: 5, concurrent: 1,
      maxBundleBytes: 100_000, maxPatchBytes: 10_000, maxTaskMinutes: 1 },
    sandbox: { cpus: 1, memoryMiB: 512, diskMiB: 256 }, network: { egress: [] },
    terms: { outputOwner: 'borrower', deletionPromise: 'Remove temporary checkout when the attempt ends.' },
  }
  const consent = vi.fn(async () => true)
  lender.remote.confirmReachAtWindow = consent
  await lender.invoke('remote.issueLendingGrant')(device.id, grantDraft)
  expect(consent).toHaveBeenCalledOnce()
  const { grant } = lender.remote.lending.list()[0]!
  await vi.waitFor(() => expect(borrower.remote.lending.list()[0]?.grant).toEqual(grant))
  const repo = testCheckout(borrowerDir)
  git(repo, 'remote', 'remove', 'origin')
  git(repo, 'config', 'user.name', 'Fixture')
  git(repo, 'config', 'user.email', 'fixture@example.test')
  git(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'feature.txt'), 'baseline\n')
  git(repo, 'add', 'feature.txt')
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Baseline')
  const project = borrower.ctx.projects.create({ orgId: borrower.ctx.orgs.active(), name: 'Synthetic borrower project' })
  borrower.ctx.projects.setFolder(project.id, repo)
  borrower.ctx.projects.setAccess(project.id, 'full')
  const task = () => borrower.ctx.projects.createTask({ projectId: project.id, name: 'Synthetic edit',
    prompt: 'Edit feature.txt.', acceptance: 'Update feature.txt.', files: ['feature.txt'] })
  const start = async (id: string) => {
    await borrower.invoke('tasks.update')(id, { agentId: borrowedSeatId(grant.id), ownerNode: borrower.ctx.nodes.self().id })
    model.next()
    await borrower.invoke('tasks.start')(id)
  }
  const receipts = (host: typeof lender) => lendingReceipts(host.remote.lending.journal(grant.id))
  const first = task()
  const review = async (id: string, text: string) => {
    await vi.waitFor(() => {
      const current = borrower.ctx.projects.task(id)!
      expect(current.status, [current.error, current.waitNotice, current.reviewNotice].join(' | ')).toBe('Review')
      expect(borrower.ctx.work.states()).toEqual([])
      expect(readFileSync(join(current.worktree!, 'feature.txt'), 'utf8')).toBe(text)
    }, { timeout: useDocker ? 55_000 : 8_000 })
  }
  await start(first.id)
  await review(first.id, 'first draft\n')
  const original = borrower.ctx.projects.task(first.id)!
  const originalFile = join(original.worktree!, 'feature.txt')
  await borrower.invoke('tasks.sendBack')(first.id, 'Replace the first draft.')
  expect(borrower.ctx.projects.task(first.id)).toMatchObject({ status: 'Backlog', branch: original.branch, worktree: original.worktree })
  expect(borrower.ctx.projects.task(first.id)?.agentId).toBeUndefined()
  await vi.waitFor(() => expect(receipts(lender)[0]).toMatchObject({ counter: 0, outcome: 'sent back' }))
  const choices = () => borrower.invoke('tasks.returnedLendingChoices')(project.id)
  expect(await choices()).toEqual({ [first.id]: grant.id })
  expect(borrower.ctx.lendingBorrower.selectedReturnedRetry(borrower.ctx.projects.task(first.id)!)).toBeUndefined()
  const linked = createApi(borrower.ctx, { local: false, peer: node.id, pickFolder: async () => undefined, openExternal: async () => undefined })
  try {
    expect(() => linked.handlers['tasks.returnedLendingChoices']!(project.id)).toThrow()
  } finally { linked.dispose() }
  await borrower.invoke('tasks.update')(first.id, { files: ['feature.txt', 'other.txt'] })
  expect(await choices()).toEqual({})
  await expect(start(first.id)).rejects.toThrow('unchanged, signed returned delivery')
  expect(run).toHaveBeenCalledTimes(1)
  await borrower.invoke('tasks.update')(first.id, { files: ['feature.txt'] })
  expect(await choices()).toEqual({ [first.id]: grant.id })
  await borrower.invoke('tasks.update')(first.id, { agentId: borrowedSeatId(grant.id), ownerNode: borrower.ctx.nodes.self().id })
  expect(await choices()).toEqual({})
  const selection = borrower.ctx.lendingBorrower.selectedReturnedRetry(borrower.ctx.projects.task(first.id)!)
  expect(selection?.runId).toEqual(expect.any(String))
  const borrowerPort = borrower.port
  await borrower.close()
  borrower = await profile(borrowerDir, borrowerPort, 'Borrower')
  await vi.waitFor(() => expect(borrower.ctx.nodes.list().find(link => link.id === node.id))
    .toMatchObject({ state: 'online', encrypted: true }))
  expect(borrower.ctx.lendingBorrower.selectedReturnedRetry(borrower.ctx.projects.task(first.id)!)).toEqual(selection)
  writeFileSync(originalFile, 'changed after return\n')
  await borrower.invoke('tasks.start')(first.id)
  await vi.waitFor(() => {
    expect(borrower.ctx.projects.task(first.id)).toMatchObject({ status: 'Backlog', error: 'The returned lending branch, base, or reviewed files changed.' })
    expect(borrower.ctx.work.states()).toEqual([])
  })
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFileSync(originalFile, 'utf8')).toBe('changed after return\n')
  writeFileSync(originalFile, 'first draft\n')
  model.next()
  await Promise.all([borrower.invoke('tasks.start')(first.id), borrower.invoke('tasks.start')(first.id)])
  const accepted = first
  await review(accepted.id, 'accepted retry\n')
  const retried = borrower.ctx.projects.task(first.id)!
  expect(retried.attempt?.runNumber).toBe(original.attempt!.runNumber + 1)
  expect(retried.attempt?.runId).toBe(selection?.runId)
  expect(retried.attempt?.runId).not.toBe(original.attempt?.runId)
  expect(retried.branch).not.toBe(original.branch)
  expect(retried.worktree).not.toBe(original.worktree)
  expect(readFileSync(originalFile, 'utf8')).toBe('first draft\n')
  expect(run).toHaveBeenCalledTimes(2)
  console.info(JSON.stringify({ phase: 'returned-task', board: 'Review', receipt: 'sent back', retainedCheckout: true,
    canAssignSameBorrowedSeat: true, sameCard: retried.id === original.id, newBranch: retried.branch !== original.branch,
    selectedAttemptSurvivedRestart: retried.attempt?.runId === selection?.runId }))
  await borrower.invoke('tasks.approve')(accepted.id)
  const published = borrower.ctx.projects.task(accepted.id)!
  expect(published).toMatchObject({ status: 'Review', reviewNotice: 'Closed without merge', branch: expect.any(String) })
  // Publish the exact approved branch in this synthetic repository's local main.
  const publishedHead = git(repo, 'rev-parse', published.branch!)
  expect(git(repo, 'rev-parse', publishedHead + '^{tree}')).toBe(published.reviewTree)
  git(repo, 'merge', '--ff-only', published.branch!)
  expect(git(repo, 'rev-parse', 'main')).toBe(publishedHead)
  await borrower.invoke('tasks.approve')(accepted.id)
  expect(borrower.ctx.projects.task(accepted.id)).toMatchObject({
    status: 'Done', completion: { kind: 'branch-in-main', head: publishedHead },
  })
  await vi.waitFor(() => expect(receipts(lender)[1]).toMatchObject({ taskId: original.id, counter: 1, outcome: 'accepted' }))
  expect(receipts(borrower)).toEqual(receipts(lender))
  expect(receipts(lender).every(receipt => verifiesLendingReceipt(receipt, grant))).toBe(true)
  const acceptedReceipt = receipts(borrower)[1]!
  if (!('outcome' in acceptedReceipt)) throw new Error('Expected settled acceptance.')
  await expect(borrower.ctx.nodes.borrowTask(node.id, grant, 'lend.outcome', { grantId: grant.id,
    taskId: accepted.id, counter: acceptedReceipt.counter, receipt: acceptedReceipt }))
    .resolves.toEqual({ receiptHash: lendingReceiptHash(acceptedReceipt) })
  expect(lender.remote.lending.list()[0]?.usage).toMatchObject({ tasks: 1, tokens: 28 })

  console.info(JSON.stringify({ phase: 'returned-and-accepted', receipts: receipts(lender).length, acceptedTasks: 1,
    retainedOriginal: readFileSync(originalFile, 'utf8') === 'first draft\n' }))

  const interrupted = task()
  await start(interrupted.id)
  await vi.waitFor(() => expect(model.enteredThird()).toBe(true), { timeout: 8000 })
  await vi.waitFor(() => {
    expect(borrower.remote.lending.journal(grant.id).entries.some(({ event }) =>
      event.kind === 'started' && event.task.taskId === interrupted.id)).toBe(true)
  })
  let providerWorkspace: string | undefined
  if (useDocker) {
    const ids = sandboxContainers(lenderDir)
    expect(ids).toHaveLength(1)
    const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', ids[0]!)) as Array<{
      Destination: string; Source: string; RW: boolean
    }>
    const checkout = mounts.find(mount => mount.Destination === '/checkout')
    expect(checkout).toMatchObject({ RW: false, Source: expect.stringMatching(/perkos-lending-checkout-[^/]+\/checkout$/) })
    providerWorkspace = dirname(checkout!.Source)
    expect(existsSync(providerWorkspace)).toBe(true)
  }
  lender.invoke('remote.endLendingGrant')(grant.id)
  await vi.waitFor(() => {
    expect(cancel).toHaveBeenCalledWith(grant.id)
    expect(model.stopped()).toBe(true)
    expect(borrower.remote.lending.list()[0]?.endedAt).toEqual(expect.any(Number))
    expect(lender.remote.lending.journal(grant.id).entries.some(({ event }) =>
      event.kind === 'finished' && event.task.taskId === interrupted.id && event.tokens === 7)).toBe(true)
    expect(borrower.ctx.work.states()).toEqual([])
  })
  expect(borrower.ctx.projects.task(interrupted.id)?.status).not.toBe('Review')
  expect(receipts(lender)).toHaveLength(2)
  if (providerWorkspace !== undefined) {
    expect(sandboxContainers(lenderDir)).toEqual([])
    expect(existsSync(providerWorkspace)).toBe(false)
  }

  await Promise.all([lender.close(), borrower.close()])
  const resumedLender = await profile(lenderDir, lender.port, lender.name)
  const resumedBorrower = await profile(borrowerDir, borrower.port, borrower.name)
  onTestFinished(async () => {
    await Promise.all([resumedLender.close(), resumedBorrower.close()])
    cleanup()
  })
  await vi.waitFor(() => expect(resumedBorrower.ctx.nodes.list().find(link => link.id === node.id))
    .toMatchObject({ state: 'online', encrypted: true }))
  expect(() => resumedBorrower.ctx.lendingBorrower.assertGrantActive(borrowedSeatId(grant.id))).toThrow('ended')
  expect(() => resumedBorrower.ctx.lendingBorrower.available(borrowedSeatId(grant.id))).toThrow('unavailable for new tasks')
  const ref = { grantId: grant.id, taskId: interrupted.id, counter: 0 }
  for (const method of ['lend.status', 'lend.result'] as const) {
    await expect(resumedBorrower.ctx.nodes.borrowTask(node.id, grant, method, ref)).rejects.toThrow('does not allow')
  }
  expect(run).toHaveBeenCalledTimes(3)

  const providerAudit = resumedLender.remote.lending.auditTrail(grant.id)
  const borrowerAudit = resumedBorrower.remote.lending.auditTrail(grant.id)
  expect(providerAudit.summary.access).toMatchObject({ state: 'grant-ended', journalSigned: true })
  expect(borrowerAudit.summary.access).toEqual(providerAudit.summary.access)
  expect(receipts(resumedLender)).toEqual(receipts(resumedBorrower))
  expect(readFileSync(originalFile, 'utf8')).toBe('first draft\n')
  const revoked = { task: ref, tokens: 7 }
  await vi.waitFor(() => {
    expect(resumedLender.remote.lending.auditTrail(grant.id).revokedUsage).toMatchObject(revoked)
    expect(resumedBorrower.remote.lending.auditTrail(grant.id).revokedUsage).toMatchObject(revoked)
  })
  const exported = await Promise.all([
    resumedLender.invoke('remote.exportLendingAudit')(grant.id),
    resumedBorrower.invoke('remote.exportLendingAudit')(grant.id),
  ])
  expect(exported).toEqual([true, true])
  const lenderCopy = JSON.parse(readFileSync(resumedLender.auditPath, 'utf8')) as LendingAudit
  const borrowerCopy = JSON.parse(readFileSync(resumedBorrower.auditPath, 'utf8')) as LendingAudit
  expect(verifiesLendingJournal(lenderCopy.journal, grant, grant.issuer)).toBe(true)
  expect(verifiesLendingJournal(borrowerCopy.journal, grant, grant.holder)).toBe(true)
  expect(lenderCopy.revokedUsage).toEqual(borrowerCopy.revokedUsage)
  expect(lendingReceipts(lenderCopy.journal)).toMatchObject([{ outcome: 'sent back' }, { outcome: 'accepted' }])
  resumedLender.compareWith(resumedBorrower.auditPath)
  resumedBorrower.compareWith(resumedLender.auditPath)
  const compare = () => Promise.all([
    resumedLender.invoke('remote.reconcileLendingAudit')(grant.id),
    resumedBorrower.invoke('remote.reconcileLendingAudit')(grant.id),
  ])
  const [comparison, peerComparison] = await compare()
  expect(comparison).toMatchObject({ state: 'matched', matchedReceipts: 2, matchedRevocations: 1,
    pendingClaims: 0, divergentClaims: 0, observedUsage: { tasks: 1, tokens: 35 }, metering: 'agreed' })
  expect(peerComparison).toEqual(comparison)
  const estimate = estimateLendingCost(comparison as LendingReconciliation, 'USD', '10000', '0', '0')
  expect(estimate).toEqual({ total: 'USD 0.35', perAcceptedTask: 'USD 0.35' })

  const replayed = vi.fn()
  resumedBorrower.ctx.on('lending/received', replayed)
  await resumedLender.remote.disable()
  await resumedLender.remote.enable()
  await vi.waitFor(() => expect(replayed).toHaveBeenCalled(), { timeout: 7000 })
  expect(resumedLender.remote.lending.auditTrail(grant.id).journal.head).toBe(lenderCopy.journal.head)
  expect(resumedBorrower.remote.lending.auditTrail(grant.id).journal.head).toBe(borrowerCopy.journal.head)
  expect(await compare()).toEqual([comparison, comparison])
  for (const method of ['lend.status', 'lend.result'] as const) {
    await expect(resumedBorrower.ctx.nodes.borrowTask(node.id, grant, method, ref)).rejects.toThrow('does not allow')
  }
  expect(run).toHaveBeenCalledTimes(3)
  console.info(JSON.stringify({ phase: 'revoked-during-run', access: providerAudit.summary.access.state,
    furtherAccessRejected: true, sandbox: useDocker ? 'docker' : 'fixture',
    matchedReceipts: 2, matchedRevocations: 1, acceptedTasks: 1, tokens: 35,
    pendingClaims: 0, divergentClaims: 0, metering: 'agreed', replayPreservedHeads: true,
    hypotheticalEstimateProduced: estimate !== undefined }))
}, useDocker ? 180_000 : 35_000)
