import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { devNull, homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LENDING_ACTIONS, type LendingGrant, type LendingTaskRef } from '../src/shared/contract'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { createLendingBundle, unpackLendingBundle } from '../src/main/plugins/lending/bundle'
import { LendingDesk } from '../src/main/plugins/lending/desk'
import { apply, callLendingDesk, notifyHeldLendingPatches, submitLendingTask, type DeskListener } from '../src/main/plugins/lending'
import { createLendingPatch, normalizeLendingPatch } from '../src/main/plugins/lending/patch'
import type { LendingSandbox } from '../src/main/plugins/lending/sandbox'
import type { LendingSeats } from '../src/main/plugins/lending/seat'

const token = 'ghp_' + 'SyntheticTestToken0123456789'.repeat(2)
const cap = 64 * 1024
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
}).trim()

let root: string
let borrower: string
let lender: string
let base: string

function init(repo: string, format = 'sha1') {
  git(repo, 'init', '--quiet', '--template=', '--object-format=' + format)
  git(repo, 'config', 'user.name', 'Lending Fixture')
  git(repo, 'config', 'user.email', 'lending@example.test')
  git(repo, 'config', 'commit.gpgsign', 'false')
}

function commit(repo: string, name = 'Fixture snapshot') {
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', name)
  return git(repo, 'rev-parse', 'HEAD')
}

async function lend() {
  const bundle = await createLendingBundle(borrower, base, cap)
  const lenderBase = await unpackLendingBundle(bundle.bytes, bundle, cap, lender)
  git(lender, 'config', 'user.name', 'Guest Fixture')
  git(lender, 'config', 'user.email', 'guest@example.test')
  return lenderBase
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lending-artifacts-test-'))
  borrower = join(root, 'borrower')
  lender = join(root, 'lender')
  mkdirSync(borrower)
  init(borrower)
  writeFileSync(join(borrower, 'readme.txt'), 'base\n')
  base = commit(borrower)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

it('reconstructs the exact base tree as one commit, excluding local files, later commits and history', async () => {
  // Old commit contents, metadata and local Git config must stay on the borrower's node.
  writeFileSync(join(borrower, 'previous.txt'), token)
  commit(borrower, token)
  rmSync(join(borrower, 'previous.txt'))
  writeFileSync(join(borrower, '.gitattributes'), 'readme.txt export-ignore\n')
  writeFileSync(join(borrower, 'executable file'), '#!/bin/sh\n', { mode: 0o755 })
  base = commit(borrower, token)
  writeFileSync(join(borrower, 'later.txt'), token)
  const tip = commit(borrower)
  writeFileSync(join(borrower, 'readme.txt'), token)
  writeFileSync(join(borrower, 'untracked.txt'), token)
  git(borrower, 'remote', 'add', 'origin', 'https://github.example.test/owner/repo')
  git(borrower, 'config', '--local', 'fixture.local-only', token)
  const status = git(borrower, 'status', '--porcelain')
  const refs = git(borrower, 'for-each-ref')

  const lenderBase = await lend()
  expect(lenderBase).toBe(git(lender, 'rev-parse', 'HEAD'))
  expect(git(lender, 'rev-parse', 'HEAD^{tree}')).toBe(git(borrower, 'rev-parse', base + '^{tree}'))
  expect(git(lender, 'rev-list', '--count', 'HEAD')).toBe('1')
  expect(git(lender, 'log', '-1', '--format=%B')).toBe('Lending task base')
  expect(git(lender, 'remote')).toBe('')
  expect(git(lender, 'config', '--local', '--list')).not.toContain(token)
  expect(readFileSync(join(lender, 'readme.txt'), 'utf8')).toBe('base\n')
  for (const name of ['previous.txt', 'later.txt', 'untracked.txt']) expect(existsSync(join(lender, name))).toBe(false)
  expect(git(borrower, 'status', '--porcelain')).toBe(status)
  expect(git(borrower, 'rev-parse', 'HEAD')).toBe(tip)
  expect(git(borrower, 'for-each-ref')).toBe(refs)
})

it('refuses a tracked GitHub token and reports the file', async () => {
  writeFileSync(join(borrower, 'tracked.env'), 'export GH_TOKEN=' + token + '\n')
  base = commit(borrower)
  await expect(createLendingBundle(borrower, base, cap)).rejects.toThrow('"tracked.env" contains a GitHub token')
})

it('checks bundle byte caps, the submitted hash and the submitted size before checkout', async () => {
  const bundle = await createLendingBundle(borrower, base, cap)
  expect(bundle.bundleHash).toBe(createHash('sha256').update(bundle.bytes).digest('hex'))
  expect(bundle.bundleBytes).toBe(bundle.bytes.length)
  await expect(createLendingBundle(borrower, base, bundle.bundleBytes - 1)).rejects.toThrow('bundle limit')
  await expect(unpackLendingBundle(bundle.bytes, bundle, bundle.bundleBytes - 1, lender)).rejects.toThrow('bundle limit')
  const changed = Buffer.from(bundle.bytes)
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1
  await expect(unpackLendingBundle(changed, bundle, cap, lender)).rejects.toThrow('submitted hash and size')
  await expect(unpackLendingBundle(bundle.bytes, { ...bundle, bundleBytes: bundle.bundleBytes + 1 }, cap, lender))
    .rejects.toThrow('submitted hash and size')
  expect(existsSync(lender)).toBe(false)
  await expect(unpackLendingBundle(bundle.bytes, bundle, bundle.bundleBytes, lender)).resolves.toMatch(/^[a-f\d]{40}$/)
})

it('rejects a matching bundle carrying history and removes the incomplete checkout', async () => {
  writeFileSync(join(borrower, 'readme.txt'), 'later\n')
  const tip = commit(borrower)
  git(borrower, 'update-ref', 'refs/heads/lending-base', tip)
  const file = join(root, 'history.bundle')
  git(borrower, 'bundle', 'create', file, 'refs/heads/lending-base')
  const bytes = readFileSync(file)
  const submitted = { bundleHash: createHash('sha256').update(bytes).digest('hex'), bundleBytes: bytes.length }
  await expect(unpackLendingBundle(bytes, submitted, cap, lender)).rejects.toThrow('single root commit')
  expect(existsSync(lender)).toBe(false)
})

it.each([
  { kind: 'GitHub token', reason: 'a GitHub token', content: token },
  { kind: 'assignment', reason: 'a secret in a .env assignment', content: 'FIXTURE_PASSWORD=sample-value\n' },
  { kind: 'host home path', reason: 'a lender home path', content: join(homedir(), 'private', 'fixture.txt') },
  { kind: 'sandbox home path', reason: 'a lender home path', content: '/work/home/private/fixture.txt' },
  { kind: 'binary GitHub token', reason: 'a GitHub token', content: Buffer.from('\0' + token + '\0') },
  { kind: 'UTF-16 GitHub token', reason: 'a GitHub token', content: Buffer.from('\uFEFF' + token, 'utf16le') },
])('holds a patch containing a $kind', async ({ reason, content }) => {
  const lenderBase = await lend()
  writeFileSync(join(lender, 'fixture.txt'), content)
  commit(lender)
  const result = await createLendingPatch(lender, lenderBase, cap)
  expect(result).toMatchObject({ state: 'held', unfinished: false, reason: expect.stringContaining(reason) })
  expect(result).not.toHaveProperty('patch')
  if (result.state === 'held') expect(result.localPatch.toString()).toContain('diff --git a/fixture.txt b/fixture.txt')
})

it.skipIf(process.platform === 'win32')('holds a patch with a symlink escaping via another symlink', async () => {
  symlinkSync('../fixture-private', join(borrower, 'outside'))
  base = commit(borrower)
  const lenderBase = await lend()
  symlinkSync('outside/fixture.txt', join(lender, 'output-link'))
  commit(lender)
  await expect(createLendingPatch(lender, lenderBase, cap)).resolves.toMatchObject({
    state: 'held', reason: expect.stringContaining('link outside the checkout in "output-link"'),
  })
})

it('exports an applicable unfinished patch and enforces the exact byte cap', async () => {
  const lenderBase = await lend()
  writeFileSync(join(lender, 'readme.txt'), 'partial café\n')
  commit(lender)
  writeFileSync(join(lender, 'untracked.txt'), token)
  const result = await createLendingPatch(lender, lenderBase, cap, { unfinished: true })
  expect(result).toMatchObject({ state: 'ready', unfinished: true })
  if (result.state !== 'ready') throw new Error(result.reason)
  expect(result.patch.toString()).toContain('Subject: [PATCH] Unfinished lending task')
  await expect(createLendingPatch(lender, lenderBase, result.patch.length - 1, { unfinished: true })).rejects.toThrow('patch limit')
  await expect(createLendingPatch(lender, lenderBase, result.patch.length, { unfinished: true })).resolves.toEqual(result)
  const file = join(root, 'task.patch')
  writeFileSync(file, result.patch)
  git(borrower, 'am', file)
  expect(readFileSync(join(borrower, 'readme.txt'), 'utf8')).toBe('partial café\n')
  expect(git(borrower, 'rev-parse', 'HEAD^{tree}')).toBe(git(lender, 'rev-parse', 'HEAD^{tree}'))
})

it('normalizes the returned patch against its base while leaving the borrower checkout and index alone', async () => {
  const lenderBase = await lend()
  writeFileSync(join(lender, 'readme.txt'), 'returned work\n')
  commit(lender)
  const returned = await createLendingPatch(lender, lenderBase, cap, { unfinished: true })
  if (returned.state !== 'ready') throw new Error(returned.reason)

  writeFileSync(join(borrower, 'readme.txt'), 'different committed contents\n')
  const later = commit(borrower)
  writeFileSync(join(borrower, 'staged.txt'), 'local staged file\n')
  git(borrower, 'add', 'staged.txt')
  writeFileSync(join(borrower, 'readme.txt'), 'local draft\n')
  const status = git(borrower, 'status', '--porcelain')
  const staged = git(borrower, 'write-tree')
  const refs = git(borrower, 'for-each-ref')

  const normalized = await normalizeLendingPatch(borrower, base, returned.patch, cap, { unfinished: true })
  expect(normalized).toMatchObject({ state: 'ready', unfinished: true })
  await expect(normalizeLendingPatch(borrower, later, returned.patch, cap)).rejects.toThrow('lending apply operation')
  await expect(normalizeLendingPatch(borrower, base, returned.patch, returned.patch.length - 1)).rejects.toThrow('patch limit')
  expect(git(borrower, 'status', '--porcelain')).toBe(status)
  expect(git(borrower, 'write-tree')).toBe(staged)
  expect(git(borrower, 'for-each-ref')).toBe(refs)
  expect(readFileSync(join(borrower, 'readme.txt'), 'utf8')).toBe('local draft\n')
  if (normalized.state !== 'ready') throw new Error(normalized.reason)
  const file = join(root, 'normalized.patch')
  writeFileSync(file, normalized.patch)
  git(lender, 'apply', '--check', '--reverse', file)
})

it('round-trips a SHA-256 tree and returns a clean patch with Git object IDs', async () => {
  rmSync(join(borrower, '.git'), { recursive: true, force: true })
  init(borrower, 'sha256')
  base = commit(borrower)
  const lenderBase = await lend()
  expect(lenderBase).toMatch(/^[a-f\d]{64}$/)
  writeFileSync(join(lender, 'readme.txt'), 'fresh\n')
  commit(lender)
  await expect(createLendingPatch(lender, lenderBase, cap)).resolves.toMatchObject({ state: 'ready', unfinished: false })
})

describe('lending over the pinned desk connection', () => {
  const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  let ctx: Context
  let security: LendingGrants
  let grant: LendingGrant
  let ref: LendingTaskRef
  let desk: LendingDesk
  let link: Parameters<typeof callLendingDesk>[0]
  let outsider: typeof link
  let server: ReturnType<typeof createServer>
  let incoming: ReturnType<typeof vi.fn<() => void>>
  let unfinished: boolean
  let response: unknown

  beforeEach(async () => {
    ctx = new Context()
    const issuer = key()
    const holder = key()
    const other = key()
    security = new LendingGrants(join(root, 'grants.json'), vi.fn())
    grant = security.issue(issuer, holder.jwk, 'Borrower', {
      seat: { id: 'guest', modelRoute: 'test' }, may: [...LENDING_ACTIONS],
      limits: { until: Date.now() + 60_000, taskLimit: 2, tokenBudget: 10, minuteBudget: 1, concurrent: 1,
        maxBundleBytes: 512 * 1024, maxPatchBytes: 300 * 1024, maxTaskMinutes: 1 },
      sandbox: { cpus: 1, diskMiB: 10, memoryMiB: 128 }, network: { egress: [] },
      terms: { outputOwner: 'borrower', deletionPromise: 'Delete the sandbox.' },
    })
    ref = { grantId: grant.id, taskId: 'fixture', counter: 1 }
    response = undefined
    unfinished = false
    const run: LendingSandbox['run'] = async (_grant, source, _deadline, work, capture) => {
      expect(capture?.base).toBe(git(source, 'rev-parse', 'HEAD'))
      expect(git(source, 'rev-list', '--count', 'HEAD')).toBe('1')
      expect(git(source, 'rev-parse', 'HEAD^{tree}')).toBe(git(borrower, 'rev-parse', base + '^{tree}'))
      expect(existsSync(join(source, 'untracked.txt'))).toBe(false)
      const result = await work({ signal: new AbortController().signal, run: async () => source })
      capture!.collect(await createLendingPatch(source, capture!.base, grant.limits.maxPatchBytes, { unfinished }))
      if (unfinished) throw new Error('Wall-clock limit')
      return result
    }
    const sandbox = { run, start: async () => {}, dispose: async () => {}, running: () => false } as unknown as LendingSandbox
    desk = new LendingDesk(join(root, 'desk'), security, vi.fn(), { context: () => ({}) } as unknown as LendingSeats, sandbox)
    let listen: DeskListener
    apply(ctx, { desk, sandbox, register: listener => { listen = listener; return () => {} } })
    incoming = vi.fn()
    server = createServer(issuer.certificate(), (req, res) => {
      incoming()
      if (response !== undefined) {
        req.resume()
        res.end(JSON.stringify({ result: response }))
        return
      }
      const signer = req.headers.authorization === 'Bearer other' ? other : holder
      void listen(req, res, () => ({ issuer: issuer.thumbprint, offer: () => undefined,
        borrower: () => ({ id: 'peer', key: signer.jwk, offer: () => undefined }) }))
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const address = 'https://127.0.0.1:' + (server.address() as { port: number }).port
    link = { address, lender: issuer.jwk, borrower: { key: holder, token: 'fixture' } }
    outsider = { ...link, borrower: { key: other, token: 'other' } }
  })

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await ctx.fiber.dispose()
  })

  const task = () => ({ ...ref, text: 'Update the fixture', acceptance: 'Patch applies' })
  const submit = () => submitLendingTask(link, grant, task(), borrower, base)
  const result = (peer = link) => callLendingDesk(peer, 'lend.result', ref, grant)
  const run = (edit: (source: string) => void) => desk.run(ref, grant.issuer, '', async guest => {
    const source = await guest.run([])
    edit(source)
    git(source, '-c', 'user.name=Guest Fixture', '-c', 'user.email=guest@example.test', 'commit', '--quiet', '-m', 'Result', '-a')
    return git(source, 'rev-parse', 'HEAD^{tree}')
  })
  const edit = (content: string | Buffer) => (source: string) => writeFileSync(join(source, 'readme.txt'), content)

  it('sends a bundle above the JSON limit and returns a patch that reconstructs the guest tree', async () => {
    writeFileSync(join(borrower, 'asset.bin'), randomBytes(150 * 1024))
    base = commit(borrower)
    writeFileSync(join(borrower, 'untracked.txt'), token)
    await expect(submit()).resolves.toMatchObject({ state: 'queued' })
    expect(await result()).toBeNull()
    const tree = await run(edit(randomBytes(230 * 1024)))
    const output = (await result())!
    expect(output.unfinished).toBe(false)
    const file = join(root, 'returned.patch')
    writeFileSync(file, Buffer.from(output.patch, 'base64'))
    git(borrower, 'am', file)
    expect(git(borrower, 'rev-parse', 'HEAD^{tree}')).toBe(tree)
  })

  it('refuses a planted secret on the borrower before connecting', async () => {
    writeFileSync(join(borrower, 'planted.txt'), token)
    base = commit(borrower)
    await expect(submit()).rejects.toThrow('bundle file "planted.txt"')
    expect(incoming).not.toHaveBeenCalled()
  })

  it('checks the signed grant and both peer identities before preparing or sending work', async () => {
    const tampered = { ...grant, limits: { ...grant.limits, maxBundleBytes: grant.limits.maxBundleBytes + 1 } }
    const wrongLender = { ...link, lender: key().jwk }
    const error = 'A current lending grant for this borrower and lender is required'
    const missingRepo = join(root, 'missing')
    await expect(submitLendingTask(outsider, grant, task(), missingRepo, base)).rejects.toThrow(error)
    await expect(submitLendingTask(wrongLender, grant, task(), missingRepo, base)).rejects.toThrow(error)
    await expect(submitLendingTask(link, tampered, task(), missingRepo, base)).rejects.toThrow(error)
    await expect(callLendingDesk(link, 'lend.submit', { ...task(), files: ['readme.txt'] })).rejects.toThrow(error)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(grant.limits.until)
    try {
      await expect(submitLendingTask(link, grant, task(), missingRepo, base)).rejects.toThrow(error)
    } finally { clock.mockRestore() }
    expect(incoming).not.toHaveBeenCalled()
  })

  it('rejects an acknowledgement for an earlier claim from the authenticated lender', async () => {
    response = { ...ref, counter: ref.counter - 1, state: 'queued' }
    await expect(submit()).rejects.toThrow('answered for a different task or claim')
    expect(incoming).toHaveBeenCalledOnce()
  })

  it('keeps the original claim when the caller updates its task during bundle creation', async () => {
    const draft = task()
    const pending = submitLendingTask(link, grant, draft, borrower, base)
    draft.counter += 1
    await expect(pending).resolves.toMatchObject({ counter: ref.counter, state: 'queued' })
  })

  it.each([{ state: 'unknown' }, { renewedAt: -1 }, { renewedAt: 'now' }])(
    'rejects malformed acknowledgements for the current claim (%j)', async fields => {
      response = { ...ref, state: 'queued', renewedAt: Date.now(), ...fields }
      await expect(submit()).rejects.toThrow('invalid task status')
    },
  )

  it.each(['lend.status', 'lend.cancel', 'lend.answer'] as const)('correlates a %s reply with the current claim', async method => {
    const args = { ...ref, questionId: 'fixture-question', text: 'Use the fixture.' }
    response = { ...ref, state: 'running', renewedAt: Date.now() }
    await expect(callLendingDesk(link, method, args)).resolves.toEqual(response)
    response = { ...ref, counter: ref.counter - 1, state: 'running' }
    await expect(callLendingDesk(link, method, args)).rejects.toThrow('different task or claim')
    response = { ...ref, state: 'unknown' }
    await expect(callLendingDesk(link, method, args)).rejects.toThrow('invalid task status')
  })

  it('refuses a mismatched hash and a bundle over the signed byte limit', async () => {
    const { bytes, bundleBytes } = await createLendingBundle(borrower, base, cap)
    await expect(callLendingDesk(link, 'lend.submit', { ...task(), bundleBytes,
      bundleHash: '0'.repeat(64), bundle: bytes.toString('base64') }, grant)).rejects.toThrow('submitted hash and size')
    await expect(callLendingDesk(link, 'lend.submit', { ...task(), bundleBytes: grant.limits.maxBundleBytes + 1,
      bundleHash: '0'.repeat(64), bundle: bytes.toString('base64') }, grant)).rejects.toThrow('bundle limit')
    await expect(callLendingDesk(link, 'lend.status', ref)).rejects.toThrow('no longer current')
  })

  it.each([
    ['a GitHub token', edit(token)],
    ['a lender home path', edit(join(homedir(), 'private', 'fixture.txt'))],
    ['outside the checkout', (source: string) => {
      rmSync(join(source, 'readme.txt'))
      symlinkSync('../fixture-private', join(source, 'readme.txt'))
    }],
  ] as const)('holds %s and tells the lender’s window', async (reason, change) => {
    const window = { isDestroyed: () => false } as BrowserWindow
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }))
    const stop = notifyHeldLendingPatches(ctx, desk, window, { showMessageBox, showOpenDialog: vi.fn(), showSaveDialog: vi.fn() })
    try {
      await submit()
      await run(change)
      await expect(result()).rejects.toThrow('reviewing the patch')
      expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(window, expect.objectContaining({
        title: 'Lending patch held', detail: expect.stringContaining(reason),
      }))
    } finally { stop() }
  })

  it.each(['authorized', 'other holder', 'revoked', 'broken link', 'held'] as const)(
    'checks access to an unfinished patch after expiry when %s', async status => {
      await submit()
      unfinished = true
      await expect(run(edit(status === 'held' || status === 'authorized' ? token : 'partial change\n')))
        .rejects.toThrow('Wall-clock limit')
      const clock = vi.spyOn(Date, 'now').mockReturnValue(grant.limits.until)
      try {
        if (status === 'revoked') security.end(grant.id)
        if (status === 'broken link') security.endLink(link.borrower!.key.jwk, 'lent')
        if (status === 'authorized') {
          await expect(result()).rejects.toThrow('does not allow')
          const held = await desk.reviewPatch(ref, grant.issuer)
          await expect(desk.reviewPatch(ref, grant.issuer, held)).rejects.toThrow('GitHub token')
          await desk.reviewPatch(ref, grant.issuer, Buffer.from(held.toString().replace(token, 'partial change')))
          const output = (await result())!
          expect(output.unfinished).toBe(true)
          expect(Buffer.from(output.patch, 'base64').toString()).toContain('Subject: [PATCH] Unfinished lending task')
        } else await expect(result(status === 'other holder' ? outsider : link)).rejects.toThrow('does not allow')
      } finally { clock.mockRestore() }
    },
  )

  it('enforces the outbound patch cap and keeps the general response cap for other calls', async () => {
    await submit()
    await expect(run(edit(randomBytes(grant.limits.maxPatchBytes)))).rejects.toThrow('patch limit')
    expect(await result()).toBeNull()
    response = { patch: Buffer.alloc(grant.limits.maxPatchBytes + 1).toString('base64'), unfinished: false }
    await expect(result()).rejects.toThrow('patch limit')
    await expect(callLendingDesk(link, 'lend.status', ref, grant)).rejects.toThrow('response was too large')
  })
})
