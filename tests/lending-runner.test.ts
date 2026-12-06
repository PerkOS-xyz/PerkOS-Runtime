import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { createLendingBundle } from '../src/main/plugins/lending/bundle'
import { LendingDesk } from '../src/main/plugins/lending/desk'
import { lendingContentHash, lendingReceipts, verifiesLendingReceipt } from '../src/main/plugins/lending/journal'
import { builtinLendingExecutor, LendingRunner, type LendingExecutionProfile, type LendingExecutor } from '../src/main/plugins/lending/runner'
import type { GuestCommands, LendingSandbox } from '../src/main/plugins/lending/sandbox'
import type { LendingSeats } from '../src/main/plugins/lending/seat'
import type { LendingTaskRef } from '../src/shared/contract'

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
const profile: LendingExecutionProfile = { runtime: 'fixture', model: 'approved-model', routeClass: 'local' }
const seatContext = { ...profile, prompt: 'Guest instructions and approved notes.', memory: 'Grant memory.' }
const task = { text: 'Edit the fixture.', acceptance: 'The fixture passes.', files: ['fixture.txt'] }
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perkos-lending-runner-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup() {
  const lender = key()
  const borrower = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const grant = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'fixture/approved-model' }, may: ['submit', 'status', 'events', 'result'],
    limits: { until: Date.now() + 60_000, taskLimit: 2, tokenBudget: 100, minuteBudget: 5, concurrent: 1,
      maxBundleBytes: 16_000, maxPatchBytes: 100, maxTaskMinutes: 1 },
    sandbox: { cpus: 1, memoryMiB: 512, diskMiB: 256 }, network: { egress: [] },
    terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace.' },
  })
  const ref = { grantId: grant.id, taskId: 'fixture', counter: 1 }
  const checkout = join(dir, 'sandbox-checkout')
  const guest = { signal: new AbortController().signal, run: vi.fn<GuestCommands['run']>() }
  const sandboxRun = vi.fn(async (...[, , , work]: Parameters<LendingSandbox['run']>) => work(guest))
  const seats = { context: vi.fn(() => ({ ...seatContext })) }
  const makeDesk = () => new LendingDesk(dir, grants, vi.fn(), seats as unknown as LendingSeats,
    { run: sandboxRun, running: () => false } as unknown as LendingSandbox)
  const desk = makeDesk()
  const call = (method: 'lend.submit' | 'lend.status' | 'lend.events', claim: LendingTaskRef = ref) =>
    desk.call(method, { ...claim, ...task }, borrower.thumbprint, lender.thumbprint)
  expect(call('lend.submit')).toMatchObject({ state: 'queued' })
  return { checkout, grant, grants, guest, lender, issuer: lender.thumbprint, call, desk, makeDesk, ref, sandboxRun }
}

it.each([false, true])('signs retained patch bytes only after cleanup (teardown failed: %s)', async failed => {
  const { ref, lender, makeDesk, grant, grants, guest, sandboxRun } = setup()
  const source = join(dir, 'source')
  mkdirSync(source)
  const git = (...argv: string[]) => execFileSync('git', ['-C', source, ...argv]).toString().trim()
  git('init', '-q')
  writeFileSync(join(source, 'fixture.txt'), 'Synthetic fixture\n')
  git('add', 'fixture.txt')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Base')
  const { bytes, ...bundle } = await createLendingBundle(source, git('rev-parse', 'HEAD'), grant.limits.maxBundleBytes)
  const claim = { ...ref, counter: ref.counter + 1 }
  const encoded = bytes.toString('base64')
  const desk = makeDesk()
  desk.configureJournal(() => lender, vi.fn())
  desk.call('lend.submit', { ...claim, text: task.text, acceptance: task.acceptance, ...bundle, bundle: encoded }, grant.holder, grant.issuer)
  let unpacked: string | undefined
  const patch = Buffer.from('synthetic patch')
  sandboxRun.mockImplementationOnce(async (_grant, checkout, _deadline, work, capture) => {
    unpacked = checkout
    const result = await work(guest)
    capture!.collect({ state: 'ready', patch, unfinished: false })
    expect(lendingReceipts(grants.journal(grant.id))).toEqual([])
    if (failed) throw new Error('sandbox teardown failed')
    return result
  })
  const sign = lender.sign.bind(lender)
  const observe = vi.spyOn(lender, 'sign').mockImplementation((...args) => {
    if (args[0] === 'perkos-lending-receipt-v1+jwt') {
      expect(existsSync(unpacked!)).toBe(false)
      expect(readFileSync(join(dir, 'tasks-' + grant.id + '.json'), 'utf8')).not.toContain(encoded)
    }
    return sign(...args)
  })
  try {
    const run = new LendingRunner(desk, profile, async ({ budget }) => { budget.spend(3) })
      .run(claim, grant.issuer, undefined, { holder: grant.holder, issuerKey: () => lender.jwk })
    if (failed) await expect(run).rejects.toThrow('sandbox teardown failed')
    else await run
    const restart = makeDesk()
    restart.configureJournal(() => lender, vi.fn())
    const receipts = lendingReceipts(grants.journal(grant.id))
    const result = restart.call('lend.result', claim, grant.holder, grant.issuer)
    if (failed) {
      expect(result).toBeNull()
      expect(receipts).toEqual([])
    } else {
      expect(verifiesLendingReceipt(receipts[0], grant)).toBe(true)
      expect(result).toEqual({ patch: patch.toString('base64'), unfinished: false, receipt: receipts[0] })
      expect(receipts[0]).toMatchObject({ ...claim, bundleHash: bundle.bundleHash, patchHash: lendingContentHash(patch), tokens: 3 })
    }
    expect(grants.list()[0]?.usage).toMatchObject({ tasks: 0, tokens: 3 })
  } finally { observe.mockRestore() }
})

it('passes the approved profile and grant context to the model and sends its operations to the sandbox', async () => {
  const { desk, ref, issuer, checkout, grant, guest, sandboxRun, call } = setup()
  const path = "-fixture with 'quotes'.txt"
  const after = 'Edición "literal"\n$fixture\0'
  guest.run.mockResolvedValueOnce('Original\n').mockResolvedValueOnce('').mockResolvedValueOnce('Fixture passed')
  const model = vi.fn<LendingExecutor<string>>(async ({ signal, readFile, writeFile, run }) => {
    expect(signal).toBe(guest.signal)
    expect(await readFile(path)).toBe('Original\n')
    await writeFile(path, after)
    return run(['node', '--test', 'fixture.test.js'])
  })

  await expect(new LendingRunner(desk, profile, model).run(ref, issuer, checkout)).resolves.toBe('Fixture passed')
  expect(model).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    profile, prompt: seatContext.prompt, memory: seatContext.memory, task,
  }))
  expect(sandboxRun).toHaveBeenCalledExactlyOnceWith(grant, checkout, expect.any(Number), expect.any(Function))
  expect(guest.run.mock.calls).toEqual([
    [['/usr/local/bin/node', '-e', expect.stringContaining('readFileSync'), '--', path]],
    [['/usr/local/bin/node', '-e', expect.stringContaining('writeFileSync(process.argv[1], fs.readFileSync(0))'), '--', path], after],
    [['node', '--test', 'fixture.test.js']],
  ])
  expect(call('lend.status')).toMatchObject({ state: 'done' })
})

it('starts the model once for a claim, including after a replay through a new runner', async () => {
  const { desk, makeDesk, ref, issuer, checkout, sandboxRun, call } = setup()
  let finish!: (result: string) => void
  const pending = new Promise<string>(resolve => { finish = resolve })
  const model = vi.fn<LendingExecutor<string>>().mockReturnValueOnce(pending).mockResolvedValue('next')
  const runner = new LendingRunner(desk, profile, model)
  const started = runner.run(ref, issuer, checkout)
  try {
    expect(call('lend.submit')).toMatchObject({ state: 'running' })
    await expect(runner.run(ref, issuer, checkout)).rejects.toThrow('not ready to run')
    expect(model).toHaveBeenCalledTimes(1)
    expect(sandboxRun).toHaveBeenCalledTimes(1)
  } finally {
    finish('done')
    await started
  }

  expect(call('lend.submit')).toMatchObject({ state: 'done' })
  const restarted = new LendingRunner(makeDesk(), profile, model)
  await expect(restarted.run(ref, issuer, checkout)).rejects.toThrow('not ready to run')
  expect(call('lend.events')).toMatchObject([{ state: 'queued' }, { state: 'running' }, { state: 'done' }])
  expect(model).toHaveBeenCalledTimes(1)
  expect(sandboxRun).toHaveBeenCalledTimes(1)

  const next = { ...ref, counter: ref.counter + 1 }
  expect(call('lend.submit', next)).toMatchObject({ state: 'queued' })
  await expect(restarted.run(next, issuer, checkout)).resolves.toBe('next')
  expect(model).toHaveBeenCalledTimes(2)
})

it('refuses a profile that differs from the grant before calling the model', async () => {
  const { desk, ref, issuer, checkout, guest, sandboxRun, call } = setup()
  const model = vi.fn<LendingExecutor<string>>()
  const runner = new LendingRunner(desk, { ...profile, model: 'other-model' }, model)

  await expect(runner.run(ref, issuer, checkout)).rejects.toThrow('does not match the grant’s approved model route')
  expect(model).not.toHaveBeenCalled()
  expect(sandboxRun).not.toHaveBeenCalled()
  expect(guest.run).not.toHaveBeenCalled()
  expect(call('lend.status')).toMatchObject({ state: 'failed' })
})

it('propagates a sandbox operation failure without retrying or falling back', async () => {
  const { desk, ref, issuer, checkout, guest, call } = setup()
  guest.run.mockRejectedValue(new Error('Sandbox write refused'))
  const model = vi.fn<LendingExecutor<void>>(async ({ writeFile }) => writeFile('fixture.txt', 'change'))
  const runner = new LendingRunner(desk, profile, model)

  await expect(runner.run(ref, issuer, checkout)).rejects.toThrow('Sandbox write refused')
  expect(call('lend.status')).toMatchObject({ state: 'failed' })
  await expect(runner.run(ref, issuer, checkout)).rejects.toThrow('not ready to run')
  expect(guest.run).toHaveBeenCalledTimes(1)
  expect(model).toHaveBeenCalledTimes(1)
})

it.each(['within budget', 'prompt too large'] as const)('keeps built-in credentials on the host with %s', async mode => {
  const { desk, ref, issuer, checkout, guest, grants } = setup()
  const ctx = new Context()
  const builtin = { ...profile, runtime: 'builtin' }
  const route = vi.fn(async () => ({ id: builtin.runtime, model: builtin.model, routeClass: builtin.routeClass,
    baseURL: 'http://127.0.0.1:8000/v1', apiKey: 'synthetic-host-secret', maxTokens: 128, contextWindow: 96 }))
  ctx.provide('runtimes', { get: () => ({ route }) })
  const complete = vi.fn()
    .mockReturnValueOnce({ action: 'write', path: 'fixture.txt', content: 'Sandbox change\n' })
    .mockReturnValueOnce({ action: 'done' })
  const promptTokens = mode === 'within budget' ? [1, 2, 3] : Array<number>(100).fill(1)
  const fetchModel = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init).toMatchObject({
      signal: guest.signal, redirect: 'error', headers: { authorization: 'Bearer synthetic-host-secret' },
    })
    const path = (url as URL).pathname
    if (path === '/apply-template') return Response.json({ prompt: 'formatted fixture' })
    if (path === '/tokenize') return Response.json({ tokens: promptTokens })
    expect(path).toBe('/completion')
    const action = complete(JSON.parse(init!.body as string))
    return Response.json({ model: builtin.model, tokens_predicted: 5, content: JSON.stringify(action) })
  })
  try {
    const execute = await builtinLendingExecutor(ctx)(builtin)
    const run = new LendingRunner(desk, profile, execute).run(ref, issuer, checkout)
    if (mode === 'prompt too large') {
      await expect(run).rejects.toThrow('no room in the token budget or model context')
      expect(complete).not.toHaveBeenCalled()
      expect(guest.run).not.toHaveBeenCalled()
      expect(grants.list()[0]?.usage.tokens).toBe(0)
    } else {
      await run
      expect(route).toHaveBeenCalledExactlyOnceWith(builtin.model)
      expect(complete).toHaveBeenNthCalledWith(1, expect.objectContaining({ prompt: promptTokens, n_predict: 90 }))
      expect(complete).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: promptTokens, n_predict: 86 }))
      expect(guest.run).toHaveBeenCalledExactlyOnceWith(
        ['/usr/local/bin/node', '-e', expect.stringContaining('writeFileSync'), '--', 'fixture.txt'], 'Sandbox change\n',
      )
      expect(grants.list()[0]?.usage.tokens).toBe(16)
    }
  } finally {
    fetchModel.mockRestore()
    await ctx.fiber.dispose()
  }
})
