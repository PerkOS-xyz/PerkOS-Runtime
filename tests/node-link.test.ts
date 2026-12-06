import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { connect, type ConnectionOptions } from 'node:tls'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../src/shared/board-events'
import { LINK_ACTIONS, type CoreEvent, type LinkPermission } from '../src/shared/contract'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { LINK_RENEW_CALL, NodeLink } from '../src/main/core/node-link'
import { NodeKey, readLinkSecret } from '../src/main/core/node-key'
import { pinnedPost, PinnedLinkAgent } from '../src/main/core/link-tls'
import { ENCRYPTED_NODE_LINK_REQUIRED } from '../src/main/core/link-retirement'
import { writeJson } from '../src/main/core/store'
import { Log } from '../src/main/core/log'
import { fileBox } from '../src/main/core/file-box'
import { Secrets } from '../src/main/core/secrets'
import { LINK_NOT_HERE, Nodes } from '../src/main/core/nodes'
import { RemoteAccess } from '../src/main/remote'
import { INTRODUCTION_WAITS } from '../src/main/core/link-requests'
import { approvePending, linkComputers } from './link-fixture'
import { freePort } from './free-port'

/**
 * Link two own computers the way the person does: each computer's window approves, once, the request the linking
 * computer left there; no coordinator or linked computer approves.
 */
async function linkOnceApproved<T>(link: () => Promise<T>, ...windows: RemoteAccess[]): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await link()
    } catch (error) {
      if (tries >= 40) throw error
      for (const remote of windows) {
        for (const request of remote.linkRequests()) if (request.introducedBy !== undefined) remote.approveLink(request.id, '')
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

vi.mock('../src/main/core/store', { spy: true })

interface Seen { tickets: string[]; sockets: string[] }

/**
 * The other computer, as far as a link can tell.
 * @param tickets - whether it hands out tickets, as this version does; an older one answers 405.
 * @param known - the token it knows.
 */
async function otherComputer(tickets: boolean, known: string, greeting = (_params: URLSearchParams): unknown => ({ hello: { seq: 0, boot: 'b' } })): Promise<{ url: string; seen: Seen; send(message: unknown): void; close(): Promise<void> }> {
  const seen: Seen = { tickets: [], sockets: [] }
  const sockets = new WebSocketServer({ noServer: true })
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/ticket' || !tickets) {
      response.writeHead(405).end()
      return
    }
    seen.tickets.push(request.headers.authorization ?? '')
    if (request.headers.authorization !== `Bearer ${known}`) response.writeHead(401).end()
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ticket: 'one-use' }))
  })
  server.on('upgrade', (request, socket, head) => {
    seen.sockets.push(request.url ?? '')
    const params = new URL(request.url ?? '/', 'http://local').searchParams
    if (params.get('ticket') !== 'one-use' && params.get('token') !== known) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      return
    }
    sockets.handleUpgrade(request, socket, head, client => client.send(JSON.stringify(greeting(params))))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    send: message => {
      for (const client of sockets.clients) client.send(JSON.stringify(message))
    },
    close: async () => {
      for (const client of sockets.clients) client.terminate()
      await new Promise(done => server.close(done))
    },
  }
}

describe('the link to another computer', () => {
  const closing: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const close of closing.splice(0)) await close()
  })

  const linkTo = async (url: string, token: string): Promise<'open' | 'unpaired'> => new Promise(resolve => {
    const link = new NodeLink(url, token, {
      state: online => {
        if (online) resolve('open')
      },
      event: () => undefined,
      reset: () => undefined,
      unpaired: () => resolve('unpaired'),
    }, { retryMinMs: 20, retryMaxMs: 60 })
    closing.push(() => link.stop())
    link.start()
  })

  it('sends its token in a header for a ticket, and opens the socket with the ticket', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'secret-token')).toBe('open')
    expect(other.seen.tickets).toEqual(['Bearer secret-token'])
    expect(other.seen.sockets).toEqual([`/ws?boardVersion=${BOARD_VERSION}&ticket=one-use`])
  })

  it('refuses an old HTTP peer at the cutoff before sending its bearer token', async () => {
    const peer = await otherComputer(true, 'fixture-token')
    closing.push(peer.close)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-09-01T00:00:00Z'))
    let refuse!: (reason: string) => void
    const refusal = new Promise<string>(resolve => { refuse = resolve })
    const link = new NodeLink(peer.url, 'fixture-token', {
      state: () => undefined, event: () => undefined, reset: () => undefined, unpaired: () => undefined, refused: refuse,
    })
    try {
      link.start()
      await expect(refusal).resolves.toBe(ENCRYPTED_NODE_LINK_REQUIRED)
      expect(peer.seen).toEqual({ tickets: [], sockets: [] })
    } finally {
      link.stop()
      clock.mockRestore()
    }
  })

  it('allows a late heartbeat before declaring the peer silent', async () => {
    const other = await otherComputer(true, 'secret-token')
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const disconnected = vi.fn()
    let connected!: () => void
    const opened = new Promise<void>(resolve => { connected = resolve })
    const link = new NodeLink(other.url, 'secret-token', {
      state: () => undefined, connected, disconnected, event: () => undefined,
      reset: () => undefined, unpaired: () => undefined,
    }, { silenceMs: 2_000 })
    try {
      link.start()
      await opened
      await vi.advanceTimersByTimeAsync(7_100)
      expect(link.open).toBe(true)
      expect(disconnected).not.toHaveBeenCalled()
      other.send({ tick: 0 })
      const reply = link.call('bots.list', [], undefined)
      other.send({ id: 1, result: true })
      await expect(reply).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(2_900)
      expect(link.open).toBe(true)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(disconnected).toHaveBeenCalledExactlyOnceWith('silence')
    } finally {
      link.stop()
      await other.close()
      vi.useRealTimers()
    }
  })

  it('is told it is unpaired when the other computer no longer knows its token', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'an-old-token')).toBe('unpaired')
    expect(other.seen.sockets).toEqual([])
  })

  it('still links to a computer on an older version, which has no tickets', async () => {
    const other = await otherComputer(false, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'secret-token')).toBe('open')
    expect(other.seen.sockets).toEqual([`/ws?boardVersion=${BOARD_VERSION}&token=secret-token`])
  })

  it('clears cached boards on reconnect when the older computer resets without boardResume', async () => {
    const other = await otherComputer(true, 'secret-token', params => params.has('since')
      ? { reset: true, seq: 2, boot: 'b' } : { hello: { seq: 0, boot: 'b' } })
    const event = vi.fn()
    const reset = vi.fn()
    const link = new NodeLink(other.url, 'secret-token', {
      state: () => undefined, event, reset, unpaired: () => undefined,
    })
    closing.push(() => link.stop(), other.close)
    link.start()
    await vi.waitFor(() => expect(link.open).toBe(true))
    const before: BoardSnapshot = { type: 'tasks', projectId: 'p', version: BOARD_VERSION, epoch: 'board', revision: 1, tasks: [] }
    other.send({ event: before, seq: 1 })
    await vi.waitFor(() => expect([...link.boardSnapshots()]).toEqual([before]))
    link.stop()
    link.start()
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1))
    expect(other.seen.sockets[1]).toContain('&since=1&boot=b')
    expect([...link.boardSnapshots()]).toEqual([])
    const after = { ...before, revision: 2 }
    other.send({ event: after })
    await vi.waitFor(() => expect([...link.boardSnapshots()]).toEqual([after]))
    expect(event).toHaveBeenLastCalledWith(after, undefined)
  })

  it('names the linked computer when it does not answer a request', async () => {
    const other = await otherComputer(true, 'secret-token')
    const link = new NodeLink(other.url, 'secret-token', {
      state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn(),
    }, { computerName: () => 'Studio' })
    closing.push(() => link.stop(), other.close)
    link.start()
    await vi.waitFor(() => expect(link.open).toBe(true))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const message = link.call('bots.update', ['builder', { name: 'Updated builder' }], AT_THE_WINDOW)
        .catch((error: Error) => error.message)
      await vi.advanceTimersByTimeAsync(66_000)
      const notice = await message
      expect(notice).toBe("Studio did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying.")
      expect(notice).not.toContain('PerkOS')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a full board when a linked computer sends a delta', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    const event = vi.fn()
    const link = new NodeLink(other.url, 'secret-token', {
      state: () => undefined, event, reset: () => undefined, unpaired: () => undefined,
    })
    closing.push(() => link.stop())
    link.start()
    await vi.waitFor(() => expect(link.open).toBe(true))

    const initial: BoardSnapshot = { type: 'tasks', projectId: 'p', version: BOARD_VERSION, revision: 1, tasks: [] }
    const delta: BoardDelta = {
      type: 'tasks/delta', projectId: 'p', version: BOARD_VERSION, revision: 2, added: [], removed: [], changed: [],
    }
    other.send({ event: initial, seq: 1 })
    other.send({ event: delta, seq: 2 })
    const updated = { ...initial, revision: 2 }
    await vi.waitFor(() => expect(event).toHaveBeenLastCalledWith(delta, updated))
    expect([...link.boardSnapshots()]).toEqual([updated])
  })

  it('handles a reply between chunks and delivers the reassembled board in order', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    const event = vi.fn()
    let connect!: () => void
    const connected = new Promise<void>(resolve => { connect = resolve })
    const link = new NodeLink(other.url, 'secret-token', {
      state: () => undefined, connected: connect, event, reset: () => undefined, unpaired: () => undefined,
    })
    closing.unshift(() => link.stop())
    link.start()
    await connected
    const initial: BoardSnapshot = { type: 'tasks', projectId: 'p', version: BOARD_VERSION, revision: 1, tasks: [] }
    const encoded = JSON.stringify({ event: initial, seq: 1 })
    const reply = link.call('bots.list', [], undefined)
    other.send({ eventChunk: encoded.slice(0, 30) })
    other.send({ id: 1, result: [] })
    await expect(reply).resolves.toEqual([])
    expect(event).not.toHaveBeenCalled()
    other.send({ eventChunk: encoded.slice(30), lastChunk: true })
    await vi.waitFor(() => expect(event).toHaveBeenCalledExactlyOnceWith(initial, undefined))
    expect([...link.boardSnapshots()]).toEqual([initial])
  })

  it('resumes from a saved position even when the last sequence was zero', async () => {
    const other = await otherComputer(true, 'secret-token')
    const dir = mkdtempSync(join(tmpdir(), 'node-position-'))
    closing.push(other.close, () => rmSync(dir, { recursive: true, force: true }))
    const positionFile = join(dir, 'position.json')
    const on = { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() }
    const first = new NodeLink(other.url, 'secret-token', on, { positionFile })
    closing.unshift(() => first.stop())
    first.start()
    await vi.waitFor(() => expect(JSON.parse(readFileSync(positionFile, 'utf8'))).toEqual({ boot: 'b', seq: 0 }))
    first.stop()

    const second = new NodeLink(other.url, 'secret-token', on, { positionFile })
    closing.unshift(() => second.stop())
    second.start()
    await vi.waitFor(() => expect(other.seen.sockets[1]).toBe(`/ws?boardVersion=${BOARD_VERSION}&ticket=one-use&since=0&boot=b`))
  })

  it('batches ordinary positions and saves milestones immediately', async () => {
    const other = await otherComputer(true, 'secret-token')
    const dir = mkdtempSync(join(tmpdir(), 'node-position-'))
    const positionFile = join(dir, 'position.json')
    const on = { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() }
    const link = new NodeLink(other.url, 'secret-token', on, { positionFile })
    closing.push(() => link.stop(), other.close, () => rmSync(dir, { recursive: true, force: true }))
    link.start()
    const saved = (): unknown => JSON.parse(readFileSync(positionFile, 'utf8')) as unknown
    await vi.waitFor(() => expect(saved()).toEqual({ boot: 'b', seq: 0 }))
    vi.mocked(writeJson).mockClear()

    const turn = { type: 'turn/text', botId: 'b', chatId: 'c', turnId: 't', delta: 'x' }
    for (let seq = 1; seq <= 100; seq++) other.send({ seq, event: turn })
    await vi.waitFor(() => expect(on.event).toHaveBeenCalledTimes(100))
    expect(writeJson).not.toHaveBeenCalled()

    other.send({ seq: 101, event: { type: 'task/milestone', projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Task', milestone: 'finished', at: 1 } })
    await vi.waitFor(() => expect(on.event).toHaveBeenCalledTimes(101))
    expect(writeJson).toHaveBeenCalledExactlyOnceWith(positionFile, { boot: 'b', seq: 101 })

    other.send({ seq: 102, event: turn })
    await vi.waitFor(() => expect(on.event).toHaveBeenCalledTimes(102))
    link.stop()
    expect(saved()).toEqual({ boot: 'b', seq: 102 })
  })
})

it('continues startup past unreadable link credentials and uses the active credentials when only a proposal is damaged', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-unreadable-link-'))
  const active = randomBytes(32).toString('base64url')
  const other = await otherComputer(true, active)
  const ctx = new Context()
  try {
    const activeKey = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
    const proposal = { challenge: randomBytes(24).toString('base64url'), key: {}, proof: 'Unreadable fixture proposal' }
    const secret = NodeKey.linkSecret({ token: active, key: activeKey })
    const recovered = readLinkSecret(JSON.stringify({ ...JSON.parse(secret), proposal }))
    expect(recovered.token).toBe(active)
    expect(recovered.key?.thumbprint).toBe(activeKey.thumbprint)
    expect(recovered.proposal).toBeUndefined()

    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.secrets.set('node/unreadable', '{"token":"unreadable fixture credential"')
    await ctx.secrets.set('node/active', JSON.stringify({ token: active, proposal }))
    writeJson(join(dataDir, 'nodes.json'), [
      { id: 'unreadable', name: 'Unreadable peer', url: other.url, linkedAt: Date.now() },
      { id: 'active', name: 'Active peer', url: other.url, linkedAt: Date.now() },
    ])
    await ctx.plugin(Nodes, { dataDir })
    await vi.waitFor(() => expect(ctx.nodes.list().find(node => node.id === 'active')?.state).toBe('online'))
    const damaged = ctx.nodes.list().find(node => node.id === 'unreadable')
    expect(damaged).toMatchObject({
      state: 'offline', problem: 'The key for Unreadable peer could not be read on this computer. Link it again with a new code.',
    })
    expect(other.seen.tickets).toEqual([`Bearer ${active}`])
  } finally {
    await ctx.fiber.dispose()
    await other.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('retries a failed holder save with the prepared key after restarting the link', async () => {
  const current = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const challenge = randomBytes(24).toString('base64url')
  const oldToken = randomBytes(32).toString('base64url')
  const token = randomBytes(32).toString('base64url')
  const on = { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn(), failed: vi.fn() }
  let kept = oldToken
  let deny = true
  const renewal = {
    peerId: 'fixture-issuer',
    grant: 'fixture-grant',
    key: () => current,
    save: async (secret: string): Promise<void> => {
      if (deny && readLinkSecret(secret).key !== undefined) {
        deny = false
        throw new Error('Synthetic keychain save failure')
      }
      kept = secret
    },
  }
  const connect = () => {
    const link = new NodeLink('http://127.0.0.1', kept, on, { renewal })
    const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket
    link['socket'] = socket
    const restart = vi.fn()
    link['closeLink'] = restart
    const issue = vi.spyOn(link, 'call').mockResolvedValue({ token })
    return { link, socket, restart, issue }
  }

  const first = connect()
  first.link['renew'](first.socket, challenge)
  await first.link['renewing']
  const prepared = readLinkSecret(kept)
  expect(prepared.token).toBe(oldToken)
  expect(first.issue).toHaveBeenCalledExactlyOnceWith(LINK_RENEW_CALL,
    [challenge, prepared.proposal?.key.jwk, prepared.proposal?.proof], undefined)
  expect(first.socket.send).toHaveBeenCalledWith(JSON.stringify({ renewLinkFailed: challenge }))
  expect(first.restart).not.toHaveBeenCalled()

  const second = connect()
  second.link['renew'](second.socket, challenge)
  await second.link['renewing']
  expect(second.issue.mock.calls).toEqual(first.issue.mock.calls)
  expect(second.restart).toHaveBeenCalledExactlyOnceWith('session-restarted')
  const active = readLinkSecret(kept)
  expect(active.token).toBe(token)
  expect(active.key?.thumbprint).toBe(prepared.proposal?.key.thumbprint)
  expect(active.proposal).toBeUndefined()
})

describe('linking two owned computers through the one that already reaches both', () => {
  const running: Array<{ ctx: Context; remote?: RemoteAccess; dataDir: string }> = []
  afterEach(async () => {
    for (const machine of running.splice(0)) {
      await machine.remote?.dispose()
      await machine.ctx.fiber.dispose()
      rmSync(machine.dataDir, { recursive: true, force: true })
    }
  })

  async function computer(serve = false): Promise<{ ctx: Context; remote?: RemoteAccess; dataDir: string; port: number }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-owned-link-'))
    const ctx = new Context()
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
    const port = await freePort()
    const made: { ctx: Context; remote?: RemoteAccess; dataDir: string; port: number } = { ctx, dataDir, port }
    if (serve) {
      made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
      await made.remote.enable()
    }
    running.push(made)
    return made
  }

  it('records the negotiated TLS protocol and hybrid group for an encrypted node link', async () => {
    const client = await computer()
    const host = await computer(true)
    await linkComputers(client.ctx.nodes, host.remote!)

    await vi.waitFor(async () => {
      const outgoing = await client.ctx.log.query({ eventPrefix: 'node.online' })
      expect(outgoing.entries).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction: 'outgoing', protocol: 'TLSv1.3', group: 'X25519MLKEM768' }),
      }))
      const incoming = await host.ctx.log.query({ eventPrefix: 'node.online' })
      expect(incoming.entries).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction: 'incoming', protocol: 'TLSv1.3', group: null }),
      }))
    })
  })

  it('renews the token and a key signed by its old key, then reconnects and refuses the old token', async () => {
    const client = await computer()
    const host = await computer(true)
    const remote = host.remote!
    const peerId = host.ctx.nodes.self().id
    const ref = `node/${peerId}`
    await linkComputers(client.ctx.nodes, remote)
    await vi.waitFor(() => expect(remote.status().devices[0]).toMatchObject({ encrypted: true, online: true }))
    const device = remote.status().devices[0]!
    const oldToken = (await client.ctx.secrets.get(ref))!
    const oldKey = client.ctx.nodes.key!
    // Renew twice to check that the first replacement key can authorize the next one.
    await remote.renewLink(device.id)
    const first = readLinkSecret((await client.ctx.secrets.get(ref))!)
    expect(first.token).not.toBe(oldToken)
    expect(first.key?.thumbprint).not.toBe(oldKey.thumbprint)
    await vi.waitFor(() => expect(client.ctx.nodes.list()[0]).toMatchObject({ state: 'online', encrypted: true }))
    await remote.renewLink(device.id)
    const second = readLinkSecret((await client.ctx.secrets.get(ref))!)
    expect(second.token).not.toBe(first.token)
    expect(second.key?.thumbprint).not.toBe(first.key?.thumbprint)

    const saved = JSON.parse(readFileSync(join(client.dataDir, 'nodes.json'), 'utf8')) as Array<{ tlsPort: number }>
    const ticket = new URL(`https://127.0.0.1:${saved[0]!.tlsPort}/ticket`)
    const agent = new PinnedLinkAgent(host.ctx.nodes.key!.jwk)
    try {
      for (const [token, key] of [[oldToken, oldKey], [first.token, first.key!]] as const) {
        const dpop = key.proof({ method: 'POST', url: ticket.href, for: peerId, accessToken: token })
        expect((await pinnedPost(ticket, agent, { authorization: `Bearer ${token}`, dpop })).status).toBe(401)
      }
    } finally {
      agent.destroy()
    }
    await vi.waitFor(() => expect(client.ctx.nodes.list()[0]).toMatchObject({ state: 'online', encrypted: true }))
    expect(remote.status().devices[0]).toMatchObject({ fingerprint: device.fingerprint, permission: device.permission })
    expect(await client.ctx.nodes.unlink(peerId)).toBe(true)
    await vi.waitFor(() => expect(remote.status().devices).toEqual([]))
  })

  it('pairs using the encrypted port after retirement when given a saved HTTP address', async () => {
    const client = await computer()
    const host = await computer(true)
    const remote = host.remote!
    const address = `http://127.0.0.1:${remote['tlsPort']! - 1}`
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-09-01T00:00:00Z'))
    const fetches = vi.spyOn(globalThis, 'fetch')
    try {
      const code = remote.invite(address).code
      await approvePending(client.ctx.nodes, remote, await client.ctx.nodes.link(address, code))
      await vi.waitFor(() => expect(client.ctx.nodes.list()[0]).toMatchObject({ state: 'online', encrypted: true }))
      expect(fetches.mock.calls.filter(([url]) => String(url).startsWith(address))).toEqual([])
    } finally {
      fetches.mockRestore()
      clock.mockRestore()
    }
  })

  it.each(['unsigned', 'signed by another computer'])('refuses a new key that is %s and leaves the link usable', async signatureKind => {
    const client = await computer()
    const host = await computer(true)
    const remote = host.remote!
    const key = client.ctx.nodes.key!
    const renew = key.renewLink.bind(key)
    const signature = vi.spyOn(key, 'renewLink').mockImplementation((challenge, peerId) =>
      signatureKind === 'unsigned' ? { ...renew(challenge, peerId), proof: '' } : host.ctx.nodes.key!.renewLink(challenge, peerId))
    try {
      const peerId = host.ctx.nodes.self().id
      await linkComputers(client.ctx.nodes, remote)
      await vi.waitFor(() => expect(remote.status().devices[0]).toMatchObject({ encrypted: true, online: true }))
      const ref = `node/${peerId}`
      const original = readLinkSecret((await client.ctx.secrets.get(ref))!)
      const deviceId = remote.status().devices[0]!.id
      await expect(remote.renewLink(deviceId)).rejects.toThrow('The new key must be signed by the current link key.')
      const active = readLinkSecret((await client.ctx.secrets.get(ref))!)
      expect(active.token === original.token).toBe(true)
      expect(active.key?.thumbprint).toBe(original.key?.thumbprint)
      expect(remote.status().devices[0]?.renewal).toBeUndefined()
      expect(await client.ctx.nodes.call(peerId, 'nodes.load', [], AT_THE_WINDOW)).toEqual({ latest: null, series: [] })

      // The issuer discarded the refused attempt. A new attempt replaces its cached proposal.
      signature.mockRestore()
      await remote.renewLink(deviceId)
      const renewed = readLinkSecret((await client.ctx.secrets.get(ref))!)
      expect(renewed.token === original.token).toBe(false)
      expect(renewed.key?.thumbprint).toBeDefined()
      expect(remote.status().devices[0]?.renewal).toBe('renewed')
    } finally {
      signature.mockRestore()
    }
  })

  it('accepts a client offering TLS 1.2 and 1.3, and refuses a client limited to TLS 1.2', async () => {
    const client = await computer()
    const host = await computer(true)
    await linkComputers(client.ctx.nodes, host.remote!)
    const saved = JSON.parse(readFileSync(join(client.dataDir, 'nodes.json'), 'utf8')) as Array<{ tlsPort: number }>
    const negotiate = (maxVersion: ConnectionOptions['maxVersion']): Promise<string | null> => new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: saved[0]!.tlsPort, minVersion: 'TLSv1.2', maxVersion, rejectUnauthorized: false }, () => {
        resolve(socket.getProtocol())
        socket.end()
      })
      socket.once('error', reject)
    })
    await expect(negotiate('TLSv1.3')).resolves.toBe('TLSv1.3')
    await expect(negotiate('TLSv1.2')).rejects.toThrow(/protocol version|unsupported protocol/i)
  })

  it('refuses a correctly pinned server limited to TLS 1.2', async () => {
    const host = await computer()
    const key = host.ctx.nodes.key!
    const server = createHttpsServer({ ...key.certificate(), minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const agent = new PinnedLinkAgent(key.jwk)
    try {
      const { port } = server.address() as AddressInfo
      await expect(pinnedPost(new URL(`https://127.0.0.1:${port}/ticket`), agent, {})).rejects.toThrow(/protocol version|unsupported protocol/i)
    } finally {
      agent.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('stores the own-computer grant on both sides, notices and journals both, and unlinks from either', async () => {
    const laptop = await computer()
    const studio = await computer(true)
    const mini = await computer(true)
    await linkComputers(laptop.ctx.nodes, studio.remote!)
    await linkComputers(laptop.ctx.nodes, mini.remote!)
    await vi.waitFor(() => {
      expect(laptop.ctx.nodes.list()).toHaveLength(2)
      expect(laptop.ctx.nodes.list().every(node => node.state === 'online')).toBe(true)
    }, { timeout: 8000 })
    await expect(laptop.ctx.nodes.linkOwned('not-linked', studio.ctx.nodes.self().id)).rejects.toThrow(LINK_NOT_HERE)
    const studioHeard: unknown[] = []
    const miniHeard: unknown[] = []
    studio.ctx.on('link/joined', event => studioHeard.push(event))
    mini.ctx.on('link/joined', event => miniHeard.push(event))
    const studioJournal = vi.spyOn(studio.ctx.log, 'write')
    const miniJournal = vi.spyOn(mini.ctx.log, 'write')
    const studioId = studio.ctx.nodes.self().id
    const miniId = mini.ctx.nodes.self().id
    const studioJoined = { type: 'link/joined', id: studioId, name: studio.ctx.nodes.self().name }
    const miniJoined = { type: 'link/joined', id: miniId, name: mini.ctx.nodes.self().name }
    // Mini's window answers first, before Studio lets anything in.
    await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
    expect(mini.remote!.linkRequests()).toMatchObject([{ nodeId: studioId, introducedBy: { id: laptop.ctx.nodes.self().id } }])
    expect(studio.remote!.linkRequests()).toEqual([])
    expect(studio.remote!.status().devices.some(each => each.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
    // Deliver the same join announcement before Mini finishes accepting the link.
    expect(mini.ctx.nodes.receiveJoin(studioJoined.id, studioJoined.name)).toBe(true)
    const linked = await linkOnceApproved(() => laptop.ctx.nodes.linkOwned(miniId, studioId), studio.remote!, mini.remote!)
    const askedBy = { id: laptop.ctx.nodes.self().id, name: expect.any(String) }
    expect(linked.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0 })
    expect(linked.permission).not.toHaveProperty('until')
    expect(linked.permission).not.toHaveProperty('taskLimit')
    const device = () => studio.remote!.status().devices.find(each => each.fingerprint === mini.ctx.nodes.self().fingerprint)
    expect(device()?.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0 })
    expect(device()?.permission).not.toHaveProperty('until')
    expect(device()?.permission).not.toHaveProperty('taskLimit')
    expect(device()?.invitationId).toBeUndefined()
    const saved = JSON.parse(readFileSync(join(mini.dataDir, 'nodes.json'), 'utf8')) as Array<{ id: string; permission?: LinkPermission }>
    const row = saved.find(each => each.id === studioId)
    expect(row?.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0 })
    expect(row?.permission).not.toHaveProperty('until')
    expect(row?.permission).not.toHaveProperty('taskLimit')
    // Studio says the join once Mini connects: until then the laptop could still take it back.
    await vi.waitFor(() => expect(studioHeard).toEqual([miniJoined]), { timeout: 8000 })
    expect(miniHeard).toEqual([studioJoined])
    expect(studioJournal).toHaveBeenCalledWith('info', 'link.approved', { data: {
      id: miniId, fingerprint: mini.ctx.nodes.self().fingerprint, approvedBy: device()?.permission?.givenBy, askedBy,
    } })
    expect(miniJournal).toHaveBeenCalledWith('info', 'link.approved', { data: {
      id: studioId, fingerprint: studio.ctx.nodes.self().fingerprint, approvedBy: device()?.permission?.givenBy, askedBy,
    } })
    expect(studio.remote!.linkRequests()).toEqual([])
    expect(mini.remote!.currentInvitation()).toBeUndefined()
    await vi.waitFor(() => expect(mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online')).toBe(true), { timeout: 8000 })
    await mini.ctx.nodes.unlink(studioId)
    await vi.waitFor(() => {
      expect(mini.ctx.nodes.list().some(node => node.id === studioId)).toBe(false)
      expect(device()).toBeUndefined()
    }, { timeout: 8000 })
    // The approval ended with the link: linking again asks the windows again.
    await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
    expect(mini.remote!.linkRequests()).toHaveLength(1)
    await linkOnceApproved(() => laptop.ctx.nodes.linkOwned(miniId, studioId), studio.remote!, mini.remote!)
    await vi.waitFor(() => {
      expect(mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online')).toBe(true)
      expect(studioHeard).toEqual([miniJoined, miniJoined])
      expect(miniHeard).toEqual([studioJoined, studioJoined])
    }, { timeout: 8000 })
    // Either receiver can hear an announcement after its local join notice, too.
    expect(studio.ctx.nodes.receiveJoin(miniJoined.id, miniJoined.name)).toBe(true)
    expect(mini.ctx.nodes.receiveJoin(studioJoined.id, studioJoined.name)).toBe(true)
    expect(studioHeard).toEqual([miniJoined, miniJoined])
    expect(miniHeard).toEqual([studioJoined, studioJoined])
    const again = studio.remote!.status().devices.find(each => each.fingerprint === mini.ctx.nodes.self().fingerprint)
    expect(again?.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    studio.remote!.revoke(again!.id)
    await vi.waitFor(() => {
      expect(mini.ctx.nodes.list().some(node => node.id === studioId)).toBe(false)
      expect(studio.remote!.status().devices.some(each => each.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
    }, { timeout: 8000 })
  }, 30_000)
})
