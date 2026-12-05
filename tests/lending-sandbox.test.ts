import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signLendingGrant } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { egressProxy } from '../src/main/plugins/lending/egress-proxy'
import { lendingGit, lendingSnapshot } from '../src/main/plugins/lending/bundle'
import { LendingSandbox, SANDBOX_UNSUPPORTED } from '../src/main/plugins/lending/sandbox'

const docker = (...args: string[]) => execFileSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).trim()
const skipReason = (() => {
  if (process.platform !== 'linux') return SANDBOX_UNSUPPORTED
  try { docker('info'); return '' } catch { return 'A local Linux Docker daemon is required.' }
})()

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
const grantFor = (egress: string[] = []) => signLendingGrant(key(), key().jwk, {
  seat: { id: 'guest', modelRoute: 'test' }, may: ['submit'],
  limits: { until: Date.now() + 600_000, taskLimit: 1, tokenBudget: 1, minuteBudget: 5, concurrent: 1,
    maxBundleBytes: 1000, maxPatchBytes: 1000, maxTaskMinutes: 5 },
  sandbox: { cpus: 1, memoryMiB: 256, diskMiB: 8 }, network: { egress },
  terms: { outputOwner: 'borrower', deletionPromise: 'Delete the task workspace.' },
})

let root: string
let data: string
let checkout: string
let sandbox: LendingSandbox
const refused = vi.fn()
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lending-test-'))
  data = join(root, 'data')
  checkout = join(root, 'checkout')
  mkdirSync(data)
  mkdirSync(checkout, { mode: 0o755 })
  sandbox = new LendingSandbox(data, refused)
  refused.mockClear()
})
afterEach(async () => {
  await sandbox.dispose()
  rmSync(root, { recursive: true, force: true })
})

it.skipIf(process.platform === 'linux')('refuses execution on this system before invoking a command', async () => {
  const work = vi.fn()
  await expect(sandbox.run(grantFor(), checkout, Date.now() + 10_000, work)).rejects.toThrow(SANDBOX_UNSUPPORTED)
  expect(work).not.toHaveBeenCalled()
})

it('refuses an unapproved HTTP host, an unapproved CONNECT port and a name that resolves to loopback', async () => {
  const proxy = await egressProxy(['example.test', 'localhost:8080'], refused)
  const status = async (line: string) => {
    const client = proxy.open()
    client.write(line + '\r\nHost: example.test\r\nConnection: close\r\n\r\n')
    const [chunk] = await once(client, 'data')
    client.destroy()
    return String(chunk).split('\r\n')[0]
  }
  try {
    expect(await status('GET http://outside.invalid/private?token=secret HTTP/1.1')).toContain('403')
    expect(await status('CONNECT example.test:8080 HTTP/1.1')).toContain('403')
    expect(await status('CONNECT localhost:8080 HTTP/1.1')).toContain('403')
    expect(refused.mock.calls).toEqual([['outside.invalid:80'], ['example.test:8080'], ['localhost:8080']])
  } finally {
    await proxy.close()
  }
})

describe.skipIf(Boolean(skipReason))('Linux Docker sandbox' + (skipReason ? ' — skipped: ' + skipReason : ''), () => {
  const selector = () => 'com.perkos.lending-sandbox=' + createHash('sha256').update(data).digest('hex')
  const containers = () => docker('ps', '-aq', '--filter', 'label=' + selector())
  const deadline = () => Date.now() + 300_000
  const shell = (script: string) => ['/bin/sh', '-ec', script]

  it('captures an unfinished patch before the tmpfs and guest processes are removed', async () => {
    await lendingGit(checkout, ['init', '--template='])
    writeFileSync(join(checkout, 'fixture'), 'base\n')
    await lendingGit(checkout, ['add', 'fixture'])
    const tree = (await lendingGit(checkout, ['write-tree'])).toString().trim()
    const base = await lendingSnapshot(checkout, tree, 'Base')
    await lendingGit(checkout, ['update-ref', 'HEAD', base])
    // Warm the image first so the short deadline measures execution.
    await sandbox.run(grantFor(), checkout, deadline(), async () => {})
    const collect = vi.fn()
    await expect(sandbox.run(grantFor(), checkout, Date.now() + 10_000,
      guest => guest.run(shell('echo partial > fixture; sleep 60')), { base, collect })).rejects.toThrow('wall-clock limit')
    expect(collect).toHaveBeenCalledExactlyOnceWith({ state: 'ready', unfinished: true, patch: expect.any(Buffer) })
    expect(collect.mock.calls[0]![0].patch.toString()).toContain('+partial')
    expect(containers()).toBe('')
  }, 90_000)

  it('runs repository setup and hooks inside the sandbox and destroys it on completion', async () => {
    const outside = join(data, 'private')
    writeFileSync(outside, 'host data')
    writeFileSync(join(checkout, 'perkos.json'), JSON.stringify({ setup: 'test "$HOME" = /work/home && touch setup-ran' }))
    const result = await sandbox.run(grantFor(), checkout, deadline(), async guest => {
      expect(await guest.run(shell(`test -f setup-ran && test "$(id -u)" != 0 &&
        test ! -e '${outside}' && test "$HOME" != '${homedir()}' &&
        test -z "\${SSH_AUTH_SOCK-}" && test -z "\${GH_TOKEN-}" &&
        test ! -e "$HOME/.gitconfig" && test ! -e "$HOME/.codex" && test ! -e "$HOME/.claude" &&
        ! command -v gh && ! touch /checkout/forbidden &&
        git init -q && printf '#!/bin/sh\\ntouch hook-ran\\n' > .git/hooks/pre-commit &&
        chmod +x .git/hooks/pre-commit && git -c user.name=Guest -c user.email=guest@example.test commit -qm test --allow-empty &&
        test -f hook-ran && printf isolated`))).toBe('isolated')
      const id = containers()
      const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', id)) as Array<{ Source: string; Type: string }>
      expect(mounts.filter(mount => mount.Type === 'bind').map(mount => mount.Source)).toEqual([checkout])
      return id
    })
    expect(result).toMatch(/^[a-f\d]+$/)
    expect(existsSync(join(checkout, 'setup-ran'))).toBe(false)
    expect(existsSync(join(checkout, 'hook-ran'))).toBe(false)
    expect(containers()).toBe('')
  }, 310_000)

  it('passes file contents across stdin into the disposable checkout', async () => {
    const content = Buffer.alloc(256 * 1024, 0xa5)
    const expected = createHash('sha256').update(content).digest('hex')
    await sandbox.run(grantFor(), checkout, deadline(), async guest => {
      await guest.run(shell('cat > fixture.bin'), content)
      expect((await guest.run(shell('sha256sum fixture.bin'))).split(' ')[0]).toBe(expected)
      await guest.run(shell('cat > empty'), '')
      await expect(guest.run(shell('wc -c < empty'))).resolves.toBe('0\n')
      expect(() => guest.run(shell('cat > too-large'), Buffer.alloc(8 * 1024 ** 2 + 1))).toThrow('disk limit')
    })
    expect(existsSync(join(checkout, 'fixture.bin'))).toBe(false)
    expect(containers()).toBe('')
  }, 90_000)

  it('routes approved HTTP and CONNECT traffic, logs refusals, and blocks direct egress', async () => {
    const endpoint = createServer((_req, res) => res.end('model'))
    await once(endpoint.listen(0, '127.0.0.1'), 'listening')
    const address = endpoint.address()
    if (address === null || typeof address === 'string') throw new Error('Missing test endpoint')
    const host = '127.0.0.1:' + address.port
    const grant = grantFor([host])
    try {
      await sandbox.run(grant, checkout, deadline(), async guest => {
        const fetch = (flags: string[]) => guest.run(['curl', '--max-time', '5', ...flags, 'http://' + host])
        await expect(fetch(['-fsS'])).resolves.toBe('model')
        await expect(fetch(['--proxytunnel', '-fsS'])).resolves.toBe('model')
        await expect(fetch(['--noproxy', '*', '-fsS'])).rejects.toThrow()
        await expect(guest.run(['curl', '-sS', '--max-time', '5', '-o', '/dev/null', '-w', '%{http_code}',
          'http://outside.invalid/ignored'])).resolves.toBe('403')
        expect(refused).toHaveBeenCalledWith(grant.id, 'outside.invalid:80')
      })
    } finally {
      await new Promise<void>(resolve => endpoint.close(() => resolve()))
    }
  }, 90_000)

  it('enforces CPU quota, memory and disk caps and stops a runaway at the wall-clock limit', async () => {
    await sandbox.run(grantFor(), checkout, deadline(), async guest => {
      const config = JSON.parse(docker('inspect', '--format', '{{json .HostConfig}}', containers()))
      expect(config).toMatchObject({ NanoCpus: 1_000_000_000, Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2 })
      const cpu = await guest.run(shell('if test -f /sys/fs/cgroup/cpu.max; then cat /sys/fs/cgroup/cpu.max; ' +
        'else cd /sys/fs/cgroup/cpu && cat cpu.cfs_quota_us cpu.cfs_period_us; fi'))
      const [quota, period] = cpu.trim().split(/\s+/).map(Number)
      expect(quota).toBeGreaterThan(0)
      expect(quota).toBe(period)
      await expect(guest.run(shell('dd if=/dev/zero of=full bs=1M count=9')))
        .rejects.toMatchObject({ stderr: expect.stringContaining('No space left') })
      await guest.run(shell('rm full'))
      await expect(guest.run(['node', '-e', 'Buffer.alloc(768 * 1024 ** 2, 1); setInterval(() => {}, 1000)']))
        .rejects.toMatchObject({ code: 137 })
    })
    const work = vi.fn(guest => guest.run(shell('while :; do :; done')))
    await expect(sandbox.run(grantFor(), checkout, Date.now() + 10_000, work)).rejects.toThrow('wall-clock limit')
    expect(work).toHaveBeenCalledOnce()
    expect(containers()).toBe('')
  }, 90_000)

  it('kills cancelled containers and reaps labelled leftovers after a restart', async () => {
    const grant = grantFor()
    let image = ''
    await expect(sandbox.run(grant, checkout, deadline(), async guest => {
      image = docker('inspect', '--format', '{{.Image}}', containers())
      const command = guest.run(shell('sleep 200'))
      sandbox.cancel(grant.id)
      await command
    })).rejects.toThrow('cancelled')
    expect(containers()).toBe('')
    const id = docker('create', '--label', selector(), '--network', 'none', image, 'sleep', '200')
    try {
      docker('start', id)
      expect(containers()).toBe(id.slice(0, 12))
      await new LendingSandbox(data, refused).start()
      expect(containers()).toBe('')
    } finally {
      if (containers()) docker('rm', '-f', id)
    }
  }, 90_000)
})
