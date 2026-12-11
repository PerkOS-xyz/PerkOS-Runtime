import { approvePending, legacyComputer } from './link-fixture'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { applyBoardEvent, BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../src/shared/board-events'
import { LENDING_ACTIONS, LENDING_ROUTE_NOTICE, LINK_ACTIONS, type CoreEvent, type LendingDeskCalls, type LendingGrant, type LendingGrantDraft, type RuntimeStatus } from '../src/shared/contract'
import { LINK_EVENT_CHARS, LINK_EVENT_CHUNKS } from '../src/shared/linked-timeout'
import { LINK_QUEUE_CHARS } from '../src/main/core/link-queue'
import { Coordinator } from '../src/coordinator/client'
import { Projects } from '../src/main/core/projects'
import { projectBuilders } from '../src/main/core/runtime'
import { WorkOrders } from '../src/main/core/work-orders'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { Agent as HttpsAgent, get as httpsGet, request as httpsRequest, Server as HttpsServer } from 'node:https'
import { TLSSocket } from 'node:tls'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Runtimes } from '../src/main/core/runtimes'
import { AT_THE_WINDOW, type Asking } from '../src/shared/initiator'
import { fileBox } from '../src/main/core/file-box'
import { Orgs } from '../src/main/core/orgs'
import { Log } from '../src/main/core/log'
import { LINK_RENEW_CALL, linkedReachProgress, NodeLink } from '../src/main/core/node-link'
import { readJson, writeJson } from '../src/main/core/store'
import { Secrets } from '../src/main/core/secrets'
import { LINK_FROM_OWNED, LINK_GUEST, Nodes } from '../src/main/core/nodes'
import { pinnedPost, PinnedLinkAgent } from '../src/main/core/link-tls'
import { ENCRYPTED_NODE_LINK_REQUIRED } from '../src/main/core/link-retirement'
import { INTRODUCTION_WAITS, IntroductionWaits } from '../src/main/core/link-requests'
import { NodeKey, thumbprintOf } from '../src/main/core/node-key'
import { grantId, LINK_ENDED, tokenHash } from '../src/main/core/link-ended'
import { LENDING_GRANTS_HEADER } from '../src/main/core/lending-grant'
import { callLendingDesk, LENDING_NOT_SUPPORTED, LENDING_PATH } from '../src/main/plugins/lending'
import { countersignLendingReceipt, lendingContentHash, lendingReceiptHash, signLendingReceipt } from '../src/main/plugins/lending/journal'
import { nodeFingerprint } from '../src/shared/key'
import { PERKOS_API } from '../src/shared/perkos-addresses'
import { fromJson, linkNetwork, nearby, RemoteAccess, snapshotKey, TICKET_TTL_MS, type LinkReachRequest } from '../src/main/remote'
import { freePort } from './free-port'
import { forOthers, forwardEvents } from '../src/main/events'
import { COORDINATOR_CANNOT_APPROVE, createApi, VIEW_ONLY } from '../src/main/api'
import { confirmReach, type ReachMessage } from '../src/main/reach-confirm'
import type {} from '../src/main/core/terminals'

vi.mock('../src/main/core/store', { spy: true })
vi.mock('node:child_process', { spy: true })
vi.mock('node:os', { spy: true })

it.each([
  ['8.8.8.8', 'Outside your network'],
  ['::ffff:192.168.1.20', 'Same network'],
  ['100.111.238.93', 'Private overlay network'],
  ['fd7a:115c:a1e0::1', 'Private overlay network'],
])('describes %s as %s using the address alone', (ip, expected) => {
  expect(linkNetwork(ip)).toBe(expected)
})

describe('nearby', () => {
  it('lets in this computer, private networks and Tailscale, and nothing else', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.0.0.5', '172.16.0.1', '172.31.255.1', '100.64.0.1', '100.111.238.93', 'fd7a:115c:a1e0::1', 'fe80::1']) {
      expect(nearby(address), address).toBe(true)
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', undefined]) {
      expect(nearby(address), String(address)).toBe(false)
    }
  })
})

describe('fromJson', () => {
  it('reads null arguments as absent, as the window\'s IPC delivers them', () => {
    expect(fromJson(['kilo', null])).toEqual(['kilo', undefined])
    expect(fromJson(['a', 0, false, ''])).toEqual(['a', 0, false, ''])
    expect(fromJson(undefined)).toEqual([])
  })
})

describe('fileBox', () => {
  it('encrypts and opens a secret with a key only this account can read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perkos-box-'))
    try {
      const box = fileBox(dir)
      const sealed = await box.encrypt('gsk_example')
      expect(sealed.toString('utf8')).not.toContain('gsk_example')
      expect(await fileBox(dir).decrypt(sealed)).toBe('gsk_example')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('keeps one renewal through timeout and restart, then cuts off old credentials', async () => {
  class LinkWire extends EventEmitter {
    readonly OPEN = WebSocket.OPEN
    readonly bufferedAmount = 0
    readyState: number = this.OPEN
    readonly frames: Array<{ renewLink?: string; result?: { token: string }; error?: string }> = []
    constructor(readonly renewable: boolean) { super() }
    send(raw: string, done?: () => void): void {
      this.frames.push(JSON.parse(raw))
      done?.()
    }
    terminate(): void {
      if (this.readyState !== this.OPEN) return
      this.readyState = WebSocket.CLOSED
      this.emit('close', 1006)
    }
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-renewal-'))
  const ctx = new Context()
  const options = { dataDir, webRoot: join(dataDir, 'web') }
  let remote = new RemoteAccess(ctx, options)
  const old = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const oldToken = randomBytes(32).toString('base64url')
  const deviceId = 'synthetic-device'
  const devicesFile = join(dataDir, 'devices.json')
  const page = 'https://127.0.0.1/ticket'
  const connect = (renewable: boolean) => {
    const wire = new LinkWire(renewable)
    const socket = wire as unknown as WebSocket
    const clients = remote['sockets'].clients
    clients.add(socket)
    wire.once('close', () => clients.delete(socket))
    remote['connect'](socket, deviceId, old.jwk, undefined, undefined, false, false, false, false, false, true)
    return wire
  }
  const issue = (wire: LinkWire, challenge: string, proposal: ReturnType<NodeKey['renewLink']>) => {
    wire.emit('message', JSON.stringify({ id: 1, method: LINK_RENEW_CALL, args: [challenge, proposal.key.jwk, proposal.proof] }))
    return wire.frames.at(-1)
  }
  const ask = async (token: string, key: NodeKey, tls = true) => {
    const socket = Object.setPrototypeOf({ remoteAddress: '127.0.0.1' }, tls ? TLSSocket.prototype : null)
    const dpop = key.proof({ method: 'POST', url: page, for: ctx.nodes.self().id, accessToken: token })
    const request = { socket, method: 'POST', url: '/ticket', headers: { authorization: `Bearer ${token}`, dpop } } as unknown as IncomingMessage
    let status: number | undefined
    let ticket: string | undefined
    const response = {
      writeHead(code: number) {
        status = code
        return this
      },
      end(body: string) { ticket = JSON.parse(body).ticket },
    } as unknown as ServerResponse
    await remote['handle'](request, response)
    return { status, ticket, request }
  }
  try {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    writeJson(devicesFile, [{ id: deviceId, nodeId: 'fixture-peer', name: 'Fixture', pairedAt: Date.now(), tokenHash: tokenHash(oldToken), key: old.jwk }])
    const legacy = connect(false)
    await expect(remote.renewLink(deviceId)).rejects.toThrow('update it to renew this link')
    expect(remote.status().devices[0]?.renewal).toBeUndefined()
    legacy.terminate()

    const first = connect(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const waiting = remote.renewLink(deviceId)
    const challenge = first.frames.at(-1)!.renewLink!
    const issuerId = ctx.nodes.self().id
    const replacement = old.renewLink(challenge, issuerId)
    const token = issue(first, challenge, replacement)?.result?.token
    expect(token).toMatch(/^[\w-]{43}$/)
    expect(token).not.toBe(oldToken)
    vi.advanceTimersByTime(25_000)
    await expect(waiting).resolves.toMatchObject({ devices: [{ renewal: 'pending' }] })
    vi.useRealTimers()
    const forwarded = forOthers({ type: 'remote', remote: remote.status() })
    expect(forwarded?.type === 'remote' && forwarded.remote.devices[0]).not.toHaveProperty('renewal')
    expect(readFileSync(devicesFile, 'utf8')).not.toContain(token!)

    await remote.dispose()
    remote = new RemoteAccess(ctx, options)
    expect((await remote.renewLink(deviceId, true)).devices[0]?.renewal).toBe('pending')
    const reconnected = connect(true)
    expect(reconnected.frames.at(-1)?.renewLink).toBe(challenge)
    const retry = remote.renewLink(deviceId, true)
    expect(issue(reconnected, challenge, old.renewLink(challenge, issuerId))).toMatchObject({ error: 'This link renewal already has a replacement key.' })
    expect(issue(reconnected, challenge, replacement)).toMatchObject({ result: { token } })
    expect((await ask(token!, old)).status).toBe(403)
    expect((await ask(token!, replacement.key, false)).status).toBe(401)
    const oldAdmission = await ask(oldToken, old)
    expect(oldAdmission.status).toBe(200)
    expect((await ask(token!, replacement.key)).status).toBe(200)
    expect((await retry).devices[0]?.renewal).toBe('renewed')
    expect(reconnected.readyState).toBe(WebSocket.CLOSED)
    expect(remote['admit'](oldAdmission.request, new URLSearchParams({ ticket: oldAdmission.ticket! }))).toBeUndefined()
    expect((await ask(oldToken, old)).status).toBe(401)
    expect((await ask(token!, old)).status).toBe(403)
    expect((await remote.renewLink(deviceId, true)).devices[0]?.renewal).toBe('renewed')
    expect(readJson(devicesFile, [])).toMatchObject([{ grant: grantId(tokenHash(oldToken)), tokenHash: tokenHash(token!), linkKey: replacement.key.jwk }])
  } finally {
    vi.useRealTimers()
    await remote.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

describe('remote access', () => {
  let dataDir: string
  let ctx: Context
  let remote: RemoteAccess
  let port = 0
  let base = ''

  beforeEach(async () => {
    port = await freePort()
    base = `http://127.0.0.1:${port}`
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-remote-'))
    const web = join(dataDir, 'web')
    writeFileSync(join(dataDir, 'placeholder'), '')
    ctx = new Context()
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    remote = new RemoteAccess(ctx, { dataDir, webRoot: web, port })
  })

  afterEach(async () => {
    vi.mocked(execFile).mockRestore()
    vi.mocked(networkInterfaces).mockRestore()
    vi.mocked(platform).mockRestore()
    await remote.stop()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const bearer = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } })
  const ticketFor = async (token: string): Promise<string> => (await (await fetch(`${base}/ticket`, { ...bearer(token), method: 'POST' })).json() as { ticket: string }).ticket
  const pairWith = async (code: string): Promise<Response> => fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test phone' }) })
  const tlsServer = (): Server => [...(remote as unknown as { servers: Set<Server> }).servers].find(server => server instanceof HttpsServer)!

  it('resumes cached peer boards and sends a snapshot when the base is missing or too old', async () => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Log, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shared' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Original', prompt: 'é'.repeat(8_000) })
    const current = () => ctx.projects.publishedBoard(project.id)
    await vi.waitFor(() => expect(current().tasks).toHaveLength(1))
    await remote.dispose()
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port, recentEvents: 5 })
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const events: CoreEvent[] = []
    const reset = vi.fn()
    const link = new NodeLink(base, token, {
      state: () => undefined, reset, unpaired: () => undefined, event: event => events.push(event),
    }, { retryMinMs: 60_000 })
    const boots = async () => (await ctx.log.query({ eventPrefix: 'link.filtered' })).entries
    const completed = (count: number) => vi.waitFor(async () => {
      expect((await boots()).filter(entry => (entry.data as { complete?: boolean })?.complete)).toHaveLength(count)
    })
    const boards = () => events.filter(event => event.type === 'tasks' || event.type === 'tasks/delta')
    const disconnect = async () => {
      const { socket } = link as unknown as { socket: WebSocket }
      const closed = new Promise(resolve => socket.once('close', resolve))
      socket.terminate()
      await closed
      events.length = 0
    }
    const rename = async (name: string) => {
      ctx.projects.updateTask(task.id, { name })
      await vi.waitFor(() => expect(current().tasks[0]?.name).toBe(name))
    }
    link.start()
    try {
      await completed(1)
      await vi.waitFor(() => expect(boards()).toEqual([current()]))
      const [cold] = await boots()
      expect(cold?.data).toMatchObject({ peerNodeId: 'laptop', bytes: expect.any(Number), ms: expect.any(Number) })
      expect((cold?.data as { ms: number }).ms).toBeGreaterThan(0)
      expect((cold?.data as { bytes: number }).bytes).toBeGreaterThan(Buffer.byteLength(JSON.stringify(current())))

      await disconnect()
      link.wake()
      await completed(2)
      expect(boards()).toEqual([])
      expect([...link.boardSnapshots()]).toEqual([current()])
      const [warm] = await boots()
      expect((warm?.data as { bytes: number }).bytes).toBeLessThan((cold?.data as { bytes: number }).bytes)

      await disconnect()
      for (let i = 0; i < 10; i++) ctx.emit('task/milestone', {
        type: 'task/milestone', projectId: project.id, taskId: task.id, milestone: 'needs-you', at: i,
      })
      link.wake()
      await completed(3)
      expect(reset).toHaveBeenCalledTimes(1)
      expect(boards()).toEqual([])
      expect([...link.boardSnapshots()]).toEqual([current()])

      await disconnect()
      await rename('One publication later')
      link.wake()
      await completed(4)
      await vi.waitFor(() => expect(boards()).toMatchObject([{ type: 'tasks/delta', projectId: project.id }]))
      expect([...link.boardSnapshots()]).toEqual([current()])

      await disconnect()
      await rename('Two publications behind')
      await rename('Current')
      link.wake()
      await completed(5)
      await vi.waitFor(() => expect(boards()).toEqual([current()]))

      await disconnect()
      await remote.dispose()
      // Simulate a restart with a new event history boot, keeping the board revision the peer already has.
      const replayFile = join(dataDir, 'remote-events.json')
      const beforeBoot = JSON.parse(readFileSync(replayFile, 'utf8')).boot
      rmSync(replayFile)
      remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
      await remote.enable()
      expect(JSON.parse(readFileSync(replayFile, 'utf8')).boot).not.toBe(beforeBoot)
      link.wake()
      await completed(6)
      await vi.waitFor(() => expect(boards()).toEqual([current()]))
      expect(reset).toHaveBeenCalledTimes(2)
    } finally { link.stop() }
  })

  it('paces all 16 large boards for a peer without resume and keeps sending updates', { timeout: 15_000 }, async () => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const projectIds = Array.from({ length: 16 }, (_, index) => {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: `Shared ${index}` })
      ctx.oplog.writeBatch(`project:${project.id}`, Array.from({ length: 8 }, (_, task) => ({
        entity: 'task', id: `large-${index}-${task}`, fields: { name: `Large ${task}`, prompt: 'é'.repeat(9_000) },
      })))
      return project.id
    })
    await vi.waitFor(() => {
      for (const id of projectIds) expect(ctx.projects.publishedBoard(id).tasks).toHaveLength(8)
    })
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?boardVersion=${BOARD_VERSION}&ticket=${await ticketFor(token)}`)
    const frames: Array<{ event?: CoreEvent; boardResume?: unknown }> = []
    socket.on('message', raw => frames.push(JSON.parse(String(raw))))
    const pong = vi.fn()
    socket.on('pong', pong)
    const reads: string[] = []
    const published = ctx.projects.publishedBoard.bind(ctx.projects)
    const build = vi.spyOn(ctx.projects, 'publishedBoard').mockImplementation(id => {
      if (reads.length === 0) setTimeout(() => {
        reads.push('heartbeat')
        socket.ping()
      }, 0)
      reads.push(id)
      return published(id)
    })
    try {
      await vi.waitFor(() => expect(frames.flatMap(({ event }) => event?.type === 'tasks' ? [event.projectId] : []))
        .toEqual(projectIds), { timeout: 8_000 })
      expect(frames.every(frame => frame.boardResume === undefined)).toBe(true)
      expect(reads).toEqual([projectIds[0], 'heartbeat', ...projectIds.slice(1)])
      expect(pong).toHaveBeenCalledTimes(1)
      build.mockRestore()
      const before = ctx.projects.publishedBoard(projectIds[0]!)
      ctx.projects.updateTask(before.tasks[0]!.id, { name: 'Later change' })
      await vi.waitFor(() => {
        const delta = frames.find(({ event }) => event?.type === 'tasks/delta')?.event as BoardDelta | undefined
        expect(delta).toBeDefined()
        expect(applyBoardEvent(before, delta!)?.tasks[0]?.name).toBe('Later change')
      })
    } finally {
      build.mockRestore()
      socket.terminate()
    }
  })

  it('replaces a queued bootstrap board when a scoped peer supporting deltas needs a new full board', async () => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shared' })
    ctx.projects.createTask({ projectId: project.id, name: 'Initial' })
    await vi.waitFor(() => expect(ctx.projects.publishedBoard(project.id).tasks).toHaveLength(1))
    const board = ctx.projects.publishedBoard(project.id)
    const queued = { ...board, tasks: [{ ...board.tasks[0]!, result: 'x'.repeat(LINK_EVENT_CHARS) }] }
    const delta: BoardDelta = {
      type: 'tasks/delta', projectId: project.id, version: BOARD_VERSION, epoch: board.epoch,
      revision: board.revision! + 1, added: [], removed: [],
      changed: [{ id: queued.tasks[0]!.id, fields: { name: 'Latest' }, unset: [] }],
    }
    const latest = applyBoardEvent(queued, delta)!
    const build = vi.spyOn(ctx.projects, 'publishedBoard').mockImplementationOnce(() => {
      // Publish while the initial full board is queued and before its first frame is sent.
      queueMicrotask(() => ctx.emit('tasks/published', delta, latest))
      return queued
    })
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const file = join(dataDir, 'devices.json')
    const devices = readJson(file, []) as Array<{ permission: { projects: string[] | 'all' } }>
    devices[0]!.permission.projects = [project.id]
    writeJson(file, devices)
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?boardVersion=${BOARD_VERSION}&ticket=${await ticketFor(token)}`)
    const boards: CoreEvent[] = []
    socket.on('message', raw => {
      const { event } = JSON.parse(String(raw)) as { event?: CoreEvent }
      if (event?.type === 'tasks' || event?.type === 'tasks/delta') boards.push(event)
    })
    try {
      await vi.waitFor(() => expect(boards.at(-1)).toEqual(latest))
      expect(boards).toEqual([latest])
    } finally {
      build.mockRestore()
      socket.terminate()
    }
  })

  async function reachFixture() {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Runtimes)
    await ctx.plugin(Chats, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
    const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: 'Build the menu.' })
    const peer = legacyComputer(dataDir, 'Studio', 'studio')
    await remote.enable()
    const connect = async (token: string, useTicket = false) => {
      const credentials = useTicket ? `ticket=${await ticketFor(token)}` : `token=${token}`
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${credentials}`)
      await new Promise(resolve => socket.once('open', resolve))
      let nextCall = 0
      const call = (method: string, args: unknown[], as: Asking = AT_THE_WINDOW): Promise<{ result?: unknown; error?: string }> =>
        new Promise(resolve => {
          const id = ++nextCall
          const receive = (raw: WebSocket.RawData) => {
            const answer = JSON.parse(String(raw))
            if (answer.id !== id) return
            socket.off('message', receive)
            resolve(answer)
          }
          socket.on('message', receive)
          socket.send(JSON.stringify({ id, method, args, as }))
        })
      return { call, socket }
    }
    const { call, socket } = await connect(peer.token)
    const decisions: Array<(allow: boolean) => void> = []
    const confirm = vi.fn((_request: LinkReachRequest, _signal: AbortSignal) => new Promise<boolean>(resolve => decisions.push(resolve)))
    remote.confirmReachAtWindow = confirm
    return { peer, call, socket, connect, confirm, decisions, project, bot }
  }

  it('requires local authority to approve a sensitive merge from a linked computer', async () => {
    const { peer, call, project, bot } = await reachFixture()
    ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: bot.id, name: bot.name })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Change dependencies' })
    const pr = 'https://github.com/example/repo/pull/1'
    const head = 'a'.repeat(40)
    ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', pr, approvedHead: head })
    const blocked = { id: 'merge', head, pr, summary: '', state: 'blocked' as const,
      reason: 'Needs a manual merge on GitHub: changes package.json (a sensitive path)' }
    const reset = () => ctx.projects.recordMerge(task, { ...blocked, sensitiveApprovals: [] })
    reset()
    const work: Work = Object.assign(Object.create(Work.prototype), { ctx, runs: new Map(), mergeBusy: new Set(), prepareMerge: vi.fn() })
    ctx.provide('work', work)
    const approval = 'sensitive:merge:package.json'
    const args = [task.id, approval, true] as const
    const approvals = () => ctx.projects.mergeRequest(project.id, task.id)?.sensitiveApprovals

    // The pre-upgrade link already has a grant saved on this computer.
    expect(await call('tasks.windowMergeDecision', [...args], AT_THE_WINDOW)).toHaveProperty('result')
    expect(approvals()).toEqual(['package.json'])

    reset()
    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: ['see state'] })
    expect(await call('tasks.windowMergeDecision', [...args], AT_THE_WINDOW)).toHaveProperty('error')
    expect(approvals()).toEqual([])

    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const linked = createApi(ctx, { ...host, local: false, peer: 'studio', asking: AT_THE_WINDOW })
    expect(() => linked.handlers['tasks.windowMergeDecision']!(...args)).toThrow('not allowed to approve')
    await work.mergeDecision(...args, { kind: 'computer', nodeId: 'studio', for: AT_THE_WINDOW.for })
    expect(approvals()).toEqual([])

    const window = createApi(ctx, { ...host, local: true })
    await window.handlers['tasks.mergeDecision']!(...args)
    expect(approvals()).toEqual(['package.json'])

    reset()
    remote.setLinkPermission(peer.deviceId, { agents: [bot.id], projects: [project.id], may: ['see state', 'approve and merge'] })
    expect(await call('tasks.windowMergeDecision', [...args], AT_THE_WINDOW)).toHaveProperty('result')
    expect(approvals()).toEqual(['package.json'])
  })

  it('lets a paired device approve publication only with the Act permission', async () => {
    const { connect, project } = await reachFixture()
    ctx.oplog.write(`project:${project.id}`, 'project', project.id, {
      boardColumnsEnabled: true,
      desk: { descriptor: { columns: [
        { id: 'build', label: 'Build', kind: 'build', seat: 'builder' },
        { id: 'review', label: 'Review', kind: 'review', seat: 'reviewer' },
        { id: 'approve', label: 'Approve', kind: 'approve' },
        { id: 'done', label: 'Done', kind: 'done' },
      ] } },
    })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Publish the menu' })
    const shared = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shared project' })
    const sharedTask = ctx.projects.createTask({ projectId: shared.id, name: 'Approve shared work' })
    const ship = vi.fn(() => ({ ...task, status: 'Done' }))
    const work: Work = Object.assign(Object.create(Work.prototype), {
      ctx, runs: new Map(), retryingPullRequests: new Set(), shipping: new Map(),
      finishTaskEditing: () => undefined, ship,
    })
    ctx.provide('work', work)
    const { token, deviceId } = await (await pairWith(remote.pair().pairing!.code)).json() as { token: string; deviceId: string }

    for (const [scope, error] of [['view', VIEW_ONLY], ['coordinate', COORDINATOR_CANNOT_APPROVE]] as const) {
      remote.setScope(deviceId, scope)
      const { call, socket } = await connect(token, true)
      try {
        expect(await call('tasks.approve', [task.id], AT_THE_WINDOW)).toHaveProperty('error', error)
      } finally { socket.terminate() }
    }
    expect(ship).not.toHaveBeenCalled()

    remote.setScope(deviceId, 'act')
    const { call, socket } = await connect(token, true)
    try {
      expect(await call('tasks.approve', [sharedTask.id])).toHaveProperty('error', 'Approve in PerkOS Runtime on the computer itself, not from a browser or a phone.')
      expect(await call('tasks.approve', [task.id])).toMatchObject({ result: { id: task.id, status: 'Done' } })
      expect(ship).toHaveBeenCalledOnce()
    } finally { socket.terminate() }
  })

  it('waits for the affected window to approve reach changes unless that link has its switch on', async () => {
    const { peer, call, confirm, decisions, project, bot } = await reachFixture()
    const another = legacyComputer(dataDir, 'Laptop', 'laptop')
    expect(remote.agentReachLinks()).toEqual([
      { id: peer.deviceId, name: 'Studio', delegated: false },
      { id: another.deviceId, name: 'Laptop', delegated: false },
    ])
    const changes = [
      { method: 'projects.setAccess', args: [project.id, 'full'], summary: 'Full access', read: () => ctx.projects.project(project.id)?.access, value: 'full', reset: () => ctx.projects.setAccess(project.id, 'ask') },
      { method: 'chats.setAccess', args: [bot.id, 'full'], summary: 'Full access', read: () => ctx.chats.access(bot.id), value: 'full', reset: () => ctx.chats.setAccess(bot.id, 'ask') },
      { method: 'projects.setFolderPath', args: [project.id, dataDir], summary: 'project folder', read: () => ctx.projects.project(project.id)?.folder, value: dataDir, reset: () => ctx.projects.setFolder(project.id, undefined) },
      { method: 'chats.setFolderPath', args: [bot.id, dataDir], summary: 'chat folder', read: () => ctx.chats.folder(bot.id), value: dataDir, reset: () => ctx.chats.setFolder(bot.id, undefined) },
      { method: 'bots.update', args: [bot.id, { instructions: 'Check the menu.' }], summary: 'instructions', read: () => ctx.bots.get(bot.id)?.instructions, value: 'Check the menu.', reset: () => ctx.bots.update(bot.id, { instructions: bot.instructions }) },
    ]
    for (const [index, change] of changes.entries()) {
      const before = change.read()
      const pending = call(change.method, change.args)
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(index + 1))
      expect(confirm.mock.calls[index]?.[0]).toMatchObject({ computer: 'Studio', change: { summary: expect.stringContaining(change.summary) } })
      expect(change.read(), change.method).toEqual(before)
      expect(await call('bots.list', [])).toHaveProperty('result')
      decisions[index]!(true)
      expect(await pending).toHaveProperty('result')
      expect(change.read(), change.method).toEqual(change.value)
      await change.reset()
    }

    expect(await call('bots.update', [bot.id, { name: 'Cook', instructions: bot.instructions }])).toMatchObject({ result: { name: 'Cook' } })
    expect(await call('chats.setAccess', [bot.id, 'ask'])).toHaveProperty('result')
    expect(await call('projects.clearFolder', [project.id])).toHaveProperty('result')
    expect(await call('bots.list', [])).toHaveProperty('result')
    expect(await call('remote.setLinkReach', [peer.deviceId, true])).toHaveProperty('error')
    expect(await call('bots.update', changes.at(-1)!.args, { for: { kind: 'agent', agentId: 'builder' } })).toHaveProperty('error')
    const allowed = [project.id, ['npm test']]
    expect(await call('projects.setAllowed', allowed)).toHaveProperty('error', 'Change this setting in the PerkOS Runtime window.')
    expect(confirm).toHaveBeenCalledTimes(changes.length)

    remote.setLinkReach(peer.deviceId, true)
    expect(remote.agentReachLinks()).toEqual([
      { id: peer.deviceId, name: 'Studio', delegated: true },
      { id: another.deviceId, name: 'Laptop', delegated: false },
    ])
    for (const change of changes) {
      expect(await call(change.method, change.args)).toHaveProperty('result')
      expect(change.read(), change.method).toEqual(change.value)
    }
    expect(await call('projects.setAllowed', allowed)).toHaveProperty('error', 'Change this setting in the PerkOS Runtime window.')
    expect(ctx.projects.project(project.id)?.allow).toBeUndefined()
    expect(confirm).toHaveBeenCalledTimes(changes.length)
    const restarted = new RemoteAccess(new Context(), { dataDir, webRoot: join(dataDir, 'web') })
    try {
      expect(restarted.agentReachLinks()).toEqual(remote.agentReachLinks())
    } finally {
      await restarted.dispose()
    }

    remote.setLinkReach(peer.deviceId, false)
    expect(await call('chats.setAccess', [bot.id, 'ask'])).toHaveProperty('result')
    const raiseAgain = call('chats.setAccess', [bot.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(changes.length + 1))
    decisions.at(-1)!(false)
    expect(await raiseAgain).toHaveProperty('error', 'The affected computer did not approve the change.')
    expect(ctx.chats.access(bot.id)).toBe('ask')

    ctx.projects.setAccess(project.id, 'ask')
    const pending = call('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(changes.length + 2))
    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: ['see state'] })
    decisions.at(-1)!(true)
    expect(await pending).toHaveProperty('error', expect.stringContaining('not allowed'))
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
  })

  async function guestSeat(subscription: boolean) {
    const status: RuntimeStatus = {
      id: 'guest-runtime', label: subscription ? 'Vendor CLI' : 'Local model', where: 'Fixture',
      local: !subscription, subscription, routeClass: subscription ? 'own-vendor' : 'local',
      state: 'ready', detail: 'Ready', models: ['test-model'], defaultModel: 'test-model', actions: [],
    }
    ctx.runtimes.add({ id: status.id, status: async () => status, async *chat() {} })
    await ctx.runtimes.refresh()
    const draft = { name: 'Guest coder', role: 'Builder', runtime: status.id, model: 'test-model', instructions: 'Guest-only instructions.', pack: [] }
    const local = createApi(ctx, { local: true, remote, pickFolder: async () => undefined, openExternal: async () => {} })
    local.handlers['remote.saveLendingSeat']!(undefined, draft)
    const [profile] = remote.lendingSeats.list()
    return { id: profile!.id, modelRoute: profile!.route!.modelRoute }
  }

  it('issues lending grants from the affected window and delivers their budgets and end to the borrower', async () => {
    const { connect } = await reachFixture()
    const seat = await guestSeat(false)
    const borrowerCtx = new Context()
    const borrowerDir = mkdtempSync(join(tmpdir(), 'perkos-borrower-'))
    await borrowerCtx.plugin(Secrets, { dataDir: borrowerDir, box: fileBox(borrowerDir) })
    await borrowerCtx.plugin(Nodes, { dataDir: borrowerDir, link: { retryMinMs: 40, retryMaxMs: 150 } })
    const borrower = new RemoteAccess(borrowerCtx, { dataDir: borrowerDir, webRoot: join(borrowerDir, 'web') })
    const coordinator = new Coordinator(port, join(dataDir, 'lending-coordinator.json'))
    const local = createApi(ctx, { local: true, remote, pickFolder: async () => undefined, openExternal: async () => {} })
    const earlierPeer = (request: IncomingMessage) => { delete request.headers[LENDING_GRANTS_HEADER] }
    const negotiated = tlsServer()
    negotiated.prependListener('upgrade', earlierPeer)
    try {
      local.handlers['remote.inviteForLending']!(base)
      const invitation = remote.currentInvitation()!
      expect(invitation.permission).toMatchObject({ agents: [], projects: [], may: [] })
      const node = await approvePending(borrowerCtx.nodes, remote, await borrowerCtx.nodes.link(base, invitation.code))
      const holder = borrowerCtx.nodes.key!.thumbprint
      const device = remote.status().devices.find(each => each.fingerprint === nodeFingerprint(borrowerCtx.nodes.key!.jwk))!
      await vi.waitFor(() => expect(remote.status().devices.find(each => each.id === device.id)).toMatchObject({ online: true, encrypted: true }))
      const draft: LendingGrantDraft = {
        seat, may: ['submit', 'result', 'status'],
        limits: { until: Date.now() + 60_000, taskLimit: 5, tokenBudget: 1000, minuteBudget: 10, concurrent: 1,
          maxBundleBytes: 1000, maxPatchBytes: 2000, maxTaskMinutes: 5 },
        sandbox: { cpus: 1, memoryMiB: 512, diskMiB: 256 },
        network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace at the end.' },
      }
      const method = 'remote.issueLendingGrant'
      const args = [device.id, draft]
      const answers: Array<(allow: boolean) => void> = []
      const confirm = vi.fn((_request: LinkReachRequest) => new Promise<boolean>(resolve => answers.push(resolve)))
      remote.confirmReachAtWindow = confirm
      const { token, deviceId } = await (await pairWith(remote.pair().pairing!.code)).json() as { token: string; deviceId: string }
      remote.setScope(deviceId, 'act')
      const phone = await connect(token, true)
      const phoneFrames: Array<{ event?: CoreEvent }> = []
      const receivePhoneFrame = (raw: WebSocket.RawData) => phoneFrames.push(JSON.parse(String(raw)))
      phone.socket.on('message', receivePhoneFrame)
      expect(await phone.call(method, args)).toHaveProperty('error', expect.stringContaining('on the computer itself'))
      expect(await phone.call('lend.grant', args)).toHaveProperty('error', expect.stringContaining('on the computer itself'))
      for (const call of ['remote.lendingSeats', 'remote.saveLendingSeat']) {
        expect(await phone.call(call, args)).toHaveProperty('error', expect.stringContaining('on the computer itself'))
      }
      await coordinator.pair(remote.pairAgent('coordinate').code, 'Lending coordinator')
      await coordinator.connect()
      await expect(coordinator.call(method, args)).rejects.toThrow('on the computer itself')
      await expect(coordinator.call('lend.grant', args)).rejects.toThrow('on the computer itself')
      const link = borrowerCtx.nodes['links'].get(node.id)!
      await expect(link.call('bots.list', [], AT_THE_WINDOW)).rejects.toThrow('not allowed')
      await expect(link.call(method, args, AT_THE_WINDOW)).rejects.toThrow('not allowed')
      remote.setLinkPermission(device.id, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
      await expect(link.call(method, args, AT_THE_WINDOW)).rejects.toThrow('on the computer itself')
      await expect(link.call('lend.grant', args, AT_THE_WINDOW)).rejects.toThrow('not allowed')
      remote.setLinkPermission(device.id, invitation.permission)
      expect(confirm).not.toHaveBeenCalled()
      await expect(local.handlers[method]!(device.id, { ...draft, sandbox: undefined })).rejects.toThrow('explicit CPU, memory and disk limits')

      const issue = () => Promise.resolve(local.handlers[method]!(...args))
      const refused = issue()
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
      expect(remote.lending.list()).toEqual([])
      answers[0]!(false)
      await expect(refused).rejects.toThrow('Confirm the lending grant')

      const accepted = issue()
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
      expect(confirm.mock.calls[1]?.[0].change.detail).toContain(`${seat.modelRoute} · Local`)
      expect(confirm.mock.calls[1]?.[0].change.detail).toContain('Sandbox 1 CPUs, 512 MiB memory, 256 MiB disk per task')
      expect(confirm.mock.calls[1]?.[0].change.detail).not.toContain(LENDING_ROUTE_NOTICE)
      answers[1]!(true)
      await accepted
      const { grant } = remote.lending.list()[0]!
      expect(grant.holder).toBe(holder)
      expect(remote.lendingSeats.context(grant.id)).toMatchObject({ prompt: 'Guest-only instructions.', routeClass: 'local' })
      // A TLS peer from before lending can still call over this link, without receiving the private grant frame.
      await expect(link.call('bots.list', [], AT_THE_WINDOW)).rejects.toThrow('not allowed')
      expect(borrower.lending.list()).toEqual([])
      negotiated.off('upgrade', earlierPeer)
      await remote.disable()
      await remote.enable()
      await vi.waitFor(() => expect(borrower.lending.list()[0]).toMatchObject({ grant, direction: 'borrowed' }))
      const lendingTask = { grantId: grant.id, taskId: 'proof', counter: 3 }
      const submit = { ...lendingTask, text: 'Update the fixture.', acceptance: 'The fixture changes.', files: ['fixture.txt'] }
      await expect(borrowerCtx.nodes.borrowTask(node.id, grant, 'lend.submit', submit)).resolves.toMatchObject({ ...lendingTask, state: 'queued' })
      await expect(borrowerCtx.nodes.borrowTask(node.id, grant, 'lend.status', lendingTask,
        AbortSignal.abort(new Error('Stopped before sending.')))).rejects.toThrow('Stopped before sending')
      await remote.renewLink(device.id)
      await vi.waitFor(() => expect(remote.status().devices.find(each => each.id === device.id))
        .toMatchObject({ renewal: 'renewed', online: true, encrypted: true }))
      await expect(borrowerCtx.nodes.borrowTask(node.id, grant, 'lend.status', lendingTask)).resolves.toMatchObject({ ...lendingTask, state: 'queued' })
      await expect(borrowerCtx.nodes.borrowTask(node.id, grant, 'lend.status', { ...lendingTask, grantId: crypto.randomUUID() }))
        .rejects.toThrow('does not match this computer link')
      const reconnectedPhone = await connect(token, true)
      reconnectedPhone.socket.on('message', receivePhoneFrame)
      expect(remote.status().lendingGrants?.[0]?.grant).toEqual(grant)
      expect(borrower.status().lendingGrants?.[0]?.grant).toEqual(grant)
      await vi.waitFor(() => expect(phoneFrames.some(frame => frame.event?.type === 'remote')).toBe(true))
      const lenderNotice = vi.fn()
      const borrowerNotice = vi.fn()
      ctx.on('lending/notice', lenderNotice)
      borrowerCtx.on('lending/notice', borrowerNotice)
      remote.lending.recordUsage(grant.id, { tasks: 4, tokens: 0, minutes: 0 })
      expect(lenderNotice).toHaveBeenCalledWith(seat.id, 'warning')
      await vi.waitFor(() => expect(borrowerNotice).toHaveBeenCalledWith(seat.id, 'warning'))
      remote.lending.recordUsage(grant.id, { tasks: 1, tokens: 0, minutes: 0 })
      expect(() => remote.lending.authorize(grant.id, holder, 'submit')).toThrow('used its budget')
      expect(lenderNotice).toHaveBeenCalledWith(seat.id, 'exhausted')
      await vi.waitFor(() => expect(borrowerNotice).toHaveBeenCalledWith(seat.id, 'exhausted'))
      expect(JSON.stringify(phoneFrames)).not.toContain(grant.id)

      await remote.disable()
      const end = 'remote.endLendingGrant'
      local.handlers[end]!(grant.id)
      expect(() => remote.lending.authorize(grant.id, holder, 'result')).toThrow('does not allow')
      expect(borrower.lending.list()[0]?.endedAt).toBeUndefined()
      await remote.enable()
      await vi.waitFor(() => expect(borrowerNotice).toHaveBeenCalledWith(seat.id, 'ended'), { timeout: 3000 })
      expect(borrower.lending.list()[0]?.endedAt).toBe(remote.lending.list()[0]?.endedAt)

      const second = issue()
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3))
      answers[2]!(true)
      await second
      const current = remote.lending.list().find(each => each.grant.id !== grant.id)!.grant
      await vi.waitFor(() => expect(borrower.lending.list().some(each => each.grant.id === current.id)).toBe(true))
      await remote.disable()
      remote.endLinkPermission(device.id)
      expect(() => remote.lending.authorize(current.id, holder, 'submit')).toThrow('does not allow')
      expect(remote.lending.updates(ctx.nodes.key!, holder)).toEqual([])
      const received = vi.fn()
      borrowerCtx.on('lending/received', received)
      await remote.enable()
      await vi.waitFor(() => expect(borrower.lending.list().find(each => each.grant.id === current.id)?.endedAt).toEqual(expect.any(Number)))
      remote.setLinkPermission(device.id, invitation.permission)
      await vi.waitFor(() => expect(borrowerCtx.nodes.list().find(each => each.id === node.id)?.permissionEnded).toBeUndefined())
      expect(received).not.toHaveBeenCalled()

      const third = issue()
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(4))
      answers[3]!(true)
      await third
      const latest = remote.lending.list().find(each => each.endedAt === undefined)!.grant
      await vi.waitFor(() => expect(borrower.lending.list().some(each => each.grant.id === latest.id && each.endedAt === undefined)).toBe(true))
      remote.revoke(device.id)
      expect(remote.lending.updates(ctx.nodes.key!, holder)).toEqual([])
      await vi.waitFor(() => expect(borrower.lending.list().find(each => each.grant.id === latest.id)?.endedAt).toEqual(expect.any(Number)))
    } finally {
      coordinator.close()
      local.dispose()
      await borrower.dispose()
      await borrowerCtx.fiber.dispose()
      rmSync(borrowerDir, { recursive: true, force: true })
    }
  })

  it('serves the fixed lending calls on their own TLS path through reconnects', async () => {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    await ctx.plugin(Runtimes)
    const seat = await guestSeat(true)
    await remote.enable()
    const borrowerDir = mkdtempSync(join(tmpdir(), 'perkos-desk-borrower-'))
    const borrower = new Context()
    await borrower.plugin(Secrets, { dataDir: borrowerDir, box: fileBox(borrowerDir) })
    await borrower.plugin(Nodes, { dataDir: borrowerDir, link: { retryMinMs: 40, retryMaxMs: 150 } })
    const saveAudit = vi.fn(async (_name: string, _json: string) => true)
    const local = createApi(ctx, { local: true, remote, saveAudit, pickFolder: async () => undefined, openExternal: async () => {} })
    const lender = ctx.nodes.key!.jwk
    const address = () => 'https://127.0.0.1:' + (tlsServer().address() as { port: number }).port
    const terms = { outputOwner: 'borrower', deletionPromise: 'Delete the workspace at the end.' } as const
    const limits = { until: Date.now() + 60_000, taskLimit: 5, tokenBudget: 1000, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 1000, maxPatchBytes: 2000, maxTaskMinutes: 5 } as const
    const offer = { seatId: seat.id, agent: { name: 'Guest coder', role: 'Builder' }, modelRoute: seat.modelRoute,
      routeClass: 'own-vendor', modelRouteNotice: LENDING_ROUTE_NOTICE, packLabels: [], terms, limits }
    const request = { purpose: 'One small change', projectName: 'Borrower project', expectedTasks: 2, limits, keepMemory: true }
    const anonymous = () => ({ address: address(), lender })
    const agent = new PinnedLinkAgent(lender)
    let phoneSocket: WebSocket | undefined
    try {
      local.handlers['remote.inviteForLending']!(base, { seatId: seat.id, limits, terms, instructions: 'Private injected data' })
      const invitation = remote.currentInvitation()!
      const invitationSecret = new URL(invitation.text).searchParams.get('lend')!
      await expect(callLendingDesk(anonymous(), 'lend.offer', { invitation: invitation.code })).rejects.toThrow('current lending invitation')
      const advertised = await callLendingDesk(anonymous(), 'lend.offer', { invitation: invitationSecret })
      expect(advertised).toEqual(offer)
      const insecure = await fetch(base + LENDING_PATH, {
        method: 'POST', body: JSON.stringify({ method: 'lend.offer', args: { invitation: invitationSecret } }),
      })
      expect(insecure.status).toBe(403)
      await expect(callLendingDesk(anonymous(), 'lend.request', request)).rejects.toThrow('current signature')

      const node = await approvePending(borrower.nodes, remote, await borrower.nodes.link(invitation.text, ''))
      const link = borrower.nodes['links'].get(node.id)!
      const linked = { token: (await borrower.secrets.get('node/' + node.id))!, key: borrower.nodes.key! }
      const desk = <M extends keyof LendingDeskCalls>(method: M, args: LendingDeskCalls[M]['args'], grant?: LendingGrant) =>
        callLendingDesk({ ...anonymous(), borrower: linked }, method, args, grant)
      const rawDesk = async (method: keyof LendingDeskCalls, args: unknown, sender = linked): Promise<unknown> => {
        const body = JSON.stringify({ method, args })
        const proof = sender.key.sign('perkos-lending-call-v1+jwt', {
          aud: thumbprintOf(lender), digest: createHash('sha256').update(body).digest('base64url'), at: Date.now(),
        })
        const response = await pinnedPost(new URL(LENDING_PATH, address()), agent,
          { authorization: 'Bearer ' + sender.token, 'perkos-lending-proof': proof }, body)
        const message = await response.json() as { result?: unknown; error?: string }
        if (!response.ok) throw new Error(message.error)
        return message.result
      }
      await expect(desk('lend.offer', { invitation: invitationSecret })).rejects.toThrow('current lending invitation')
      await expect(desk('lend.request', { ...request, expectedTasks: 6 })).rejects.toThrow('offered limits')
      await expect(desk('lend.request', { ...request, limits: { ...limits, taskLimit: 1 } })).rejects.toThrow('offered limits')
      const wrong = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
      const stolen = () => ({ ...anonymous(), borrower: { ...linked, key: wrong } })
      await expect(callLendingDesk(stolen(), 'lend.request', request)).rejects.toThrow('current signature')
      const original = JSON.stringify({ method: 'lend.request', args: request })
      const proof = linked.key.sign('perkos-lending-call-v1+jwt', {
        aud: thumbprintOf(lender), digest: createHash('sha256').update(original).digest('base64url'), at: Date.now(),
      })
      const tampered = await pinnedPost(new URL(LENDING_PATH, address()), agent,
        { authorization: 'Bearer ' + linked.token, 'perkos-lending-proof': proof }, original.replace(request.purpose, 'Another purpose'))
      expect(tampered.status).toBe(403)
      expect(remote.status().lendingRequests).toBeUndefined()
      const phone = await (await pairWith(remote.pair().pairing!.code)).json() as { token: string }
      phoneSocket = new WebSocket(base.replace('http:', 'ws:') + '/ws?ticket=' + await ticketFor(phone.token))
      const phoneEvents: CoreEvent[] = []
      phoneSocket.on('message', frame => {
        const event = JSON.parse(String(frame)).event as CoreEvent | undefined
        if (event?.type === 'remote') phoneEvents.push(event)
      })
      await new Promise<void>((resolve, reject) => {
        phoneSocket!.once('open', resolve)
        phoneSocket!.once('error', reject)
      })
      await expect(desk('lend.request', request)).resolves.toEqual({ received: true })
      await expect(desk('lend.request', request)).resolves.toEqual({ received: true })
      expect(remote.status().lendingRequests).toEqual([expect.objectContaining({ ...request, offer, network: 'Same network' })])
      await vi.waitFor(() => expect(phoneEvents).not.toHaveLength(0))
      expect(JSON.stringify(phoneEvents)).not.toContain(request.purpose)

      const deviceId = remote.status().lendingRequests![0]!.deviceId
      const draft: LendingGrantDraft = {
        seat, may: [...LENDING_ACTIONS], terms, limits, sandbox: { cpus: 1, memoryMiB: 512, diskMiB: 256 }, network: { egress: [] },
      }
      const confirm = vi.fn(async (_request: LinkReachRequest) => true)
      remote.confirmReachAtWindow = confirm
      await expect(local.handlers['lend.grant']!(deviceId, { ...draft, limits: { ...limits, taskLimit: 6 } })).rejects.toThrow('requested limits')
      await local.handlers['lend.grant']!(deviceId, draft)
      expect(confirm.mock.calls[0]?.[0].change.detail).toContain(request.purpose)
      expect(confirm.mock.calls[0]?.[0].change.detail).toContain(`${offer.modelRoute} · Own subscription\n${LENDING_ROUTE_NOTICE}`)
      expect(confirm.mock.calls[0]?.[0].change.detail).toContain('asked to keep the grant’s memory')
      expect(remote.status().lendingRequests).toBeUndefined()

      for (const method of ['bots.list', 'remote.status', 'lend.grant', 'constructor', '__proto__']) {
        const denied = await pinnedPost(new URL(LENDING_PATH, address()), agent, { authorization: 'Bearer ' + linked.token },
          JSON.stringify({ method, args: {} }))
        expect(denied.status, method).toBe(403)
        expect(await denied.json()).toEqual({ error: 'This call is not available at the lending desk.' })
      }
      expect(await refused(base.replace('http:', 'ws:') + LENDING_PATH + '?ticket=' + await ticketFor(phone.token))).toBe(405)

      const { grant } = remote.lending.list()[0]!
      remote.lendingSeats.remember(grant.id, 'Borrower memory')
      const ref = { grantId: grant.id, taskId: 'task-1', counter: 4 }
      const task = { ...ref, text: 'Update the docs.', acceptance: 'Explain the change.', files: ['docs/start.md'] }
      await expect(desk('lend.submit', task, grant)).resolves.toMatchObject({ ...ref, state: 'queued' })
      await remote.disable()
      await remote.enable()
      await expect(desk('lend.submit', task, grant)).resolves.toMatchObject({ ...ref, state: 'queued' })
      await expect(desk('lend.events', ref)).resolves.toEqual([{ state: 'queued', at: expect.any(Number) }])
      const question = remote.lendingDesk.ask(ref, 'Which heading?', ctx.nodes.key!.thumbprint)
      await expect(desk('lend.status', ref)).resolves.toMatchObject({ state: 'waiting for an answer', renewedAt: expect.any(Number),
        questions: [{ id: question.id, kind: 'asked' }] })
      await expect(desk('lend.ask', ref)).resolves.toEqual(question)
      const answer = { ...ref, questionId: question.id, text: 'The first one.' }
      await expect(desk('lend.answer', answer)).resolves.toMatchObject({ state: 'queued',
        questions: [{ id: question.id, kind: 'asked' }, { id: question.id, kind: 'answered' }] })
      await expect(desk('lend.result', ref)).resolves.toBeNull()
      await expect(desk('lend.cancel', ref)).resolves.toMatchObject({ state: 'cancelled' })

      const receipt = signLendingReceipt(ctx.nodes.key!, grant, { ...ref, bundleHash: lendingContentHash('bundle'),
        patchHash: lendingContentHash('patch'), tokens: 3, minutes: 0.2, startedAt: grant.issuedAt, endedAt: Date.now(),
        modelRoute: grant.seat.modelRoute })
      remote.lending.recordReceipt(ctx.nodes.key!, receipt, false)
      const outcome = countersignLendingReceipt(linked.key, grant, receipt, 'accepted')
      const receiptHash = lendingReceiptHash(receipt)
      const settlement = { ...ref, receipt: outcome }
      await expect(rawDesk('lend.outcome', settlement, stolen().borrower)).rejects.toThrow('current signature')
      await expect(desk('lend.outcome', { ...settlement, counter: ref.counter + 1 })).rejects.toThrow('signed outcome')
      await expect(desk('lend.outcome', settlement)).resolves.toEqual({ receiptHash })
      await expect(desk('lend.outcome', settlement)).resolves.toEqual({ receiptHash })
      expect(remote.lending.list()[0]?.usage.tasks).toBe(1)
      const audit = local.handlers['remote.lendingAudit']!(grant.id)
      expect(audit).toMatchObject({ grant, journal: { entries: expect.arrayContaining([
        expect.objectContaining({ event: { kind: 'accepted', receipt: outcome } }),
      ]) }, receiptHashes: [receiptHash], summary: {
        acceptedTasks: 1, signedReceipts: 1, countersignedReceipts: 1, reconciliation: 'difference',
      } })
      await expect(local.handlers['remote.exportLendingAudit']!(grant.id)).resolves.toBe(true)
      expect(saveAudit).toHaveBeenCalledExactlyOnceWith('lending-audit.json', expect.any(String))
      const { meteringProof: exportedProof, ...exported } = JSON.parse(saveAudit.mock.calls[0]![1])
      const { meteringProof: viewedProof, ...viewed } = JSON.parse(JSON.stringify(audit))
      expect(exported).toEqual(viewed)
      expect(exportedProof).toEqual(expect.any(String))
      // Separate reads sign the same claims with fresh signatures.
      expect(exportedProof.split('.').slice(0, 2)).toEqual(viewedProof.split('.').slice(0, 2))
      const auditHost = { remote, saveAudit, pickFolder: async () => undefined, openExternal: async () => {} }
      for (const caller of [
        { ...auditHost, local: false, scope: 'act' as const },
        { ...auditHost, local: false, peer: 'linked' },
        { ...auditHost, local: true, peer: 'linked' },
      ]) {
        const otherApi = createApi(ctx, caller)
        try {
          expect(() => otherApi.handlers['remote.lendingAudit']!(grant.id)).toThrow()
          expect(() => otherApi.handlers['remote.exportLendingAudit']!(grant.id)).toThrow()
        } finally { otherApi.dispose() }
      }

      const methods = ['lend.submit', 'lend.status', 'lend.events', 'lend.ask', 'lend.answer', 'lend.result', 'lend.end'] as const
      const args = { ...task, ...answer }
      const allRefused = (check: (method: typeof methods[number]) => Promise<unknown>, reason: string) =>
        Promise.all(methods.map(method => expect(check(method), method).rejects.toThrow(reason)))
      await allRefused(method => rawDesk(method, { ...args, grantId: crypto.randomUUID() }), 'does not allow')
      await allRefused(method => rawDesk(method, args, stolen().borrower), 'current signature')
      const another = remote.lending.issue(ctx.nodes.key!, linked.key.jwk, 'Borrower', draft)
      remote.lending.recordUsage(another.id, { tasks: 0, tokens: limits.tokenBudget, minutes: 0 })
      await allRefused(method => rawDesk(method, { ...args, grantId: another.id }), 'used its budget')
      await expect(desk('lend.end', ref)).resolves.toEqual({ ended: true })
      expect(local.handlers['remote.lendingAudit']!(grant.id)).toMatchObject({ summary: { access: { state: 'grant-ended', journalSigned: true } } })
      expect(readJson(join(dataDir, 'lending-seat-sessions', `${grant.id}.json`), null))
        .toEqual({ memory: 'Borrower memory', keepMemory: true })
      await allRefused(method => rawDesk(method, args), 'does not allow')
      await vi.waitFor(() => expect(link.open).toBe(true))

      // An authorized request may still cancel a claim after its grant runs out of budget.
      const exhausted = { ...ref, grantId: another.id }
      await expect(desk('lend.cancel', exhausted)).resolves.toMatchObject({ ...exhausted, state: 'cancelled' })
      await expect(desk('lend.cancel', { ...ref, grantId: crypto.randomUUID() })).rejects.toThrow('does not allow')
      await expect(callLendingDesk(stolen(), 'lend.cancel', exhausted)).rejects.toThrow('current signature')
      await expect(desk('lend.cancel', ref)).rejects.toThrow('does not allow')

      // Previous versions fall through to the regular unsupported HTTP response and keep their core link.
      remote.setLinkPermission(deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
      const earlierRoutes = (incoming: IncomingMessage) => { if (incoming.url === LENDING_PATH) incoming.url = '/old-unknown-path' }
      tlsServer().prependListener('request', earlierRoutes)
      await expect(desk('lend.status', ref)).rejects.toThrow(LENDING_NOT_SUPPORTED)
      await vi.waitFor(async () => expect(await link.call('bots.list', [], AT_THE_WINDOW)).toEqual(expect.any(Array)))
    } finally {
      phoneSocket?.terminate()
      agent.destroy()
      local.dispose()
      await borrower.fiber.dispose()
      rmSync(borrowerDir, { recursive: true, force: true })
    }
  })

  it('delegates reach changes only to the link whose switch was turned on', async () => {
    const { peer, call, connect, confirm, decisions, project } = await reachFixture()
    const laptop = legacyComputer(dataDir, 'Laptop', 'laptop')
    const { call: callFromLaptop } = await connect(laptop.token)
    remote.setLinkReach(peer.deviceId, true)

    expect(await call('projects.setAccess', [project.id, 'full'])).toHaveProperty('result')
    expect(ctx.projects.project(project.id)?.access).toBe('full')
    expect(confirm).not.toHaveBeenCalled()

    ctx.projects.setAccess(project.id, 'ask')
    const pending = callFromLaptop('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0].computer).toBe('Laptop')
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
    decisions[0]!(false)
    expect(await pending).toHaveProperty('error', 'The affected computer did not approve the change.')
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
  })

  it('requires an affected window unless an active link has delegation', async () => {
    const { peer, call, connect, project } = await reachFixture()
    delete remote.confirmReachAtWindow

    const args = [project.id, 'full']
    expect(await call('projects.setAccess', args)).toHaveProperty('error', expect.stringContaining('window on the affected computer'))
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
    expect(await call('bots.list', [])).toHaveProperty('result')

    remote.setLinkReach(peer.deviceId, true)
    expect(await call('projects.setAccess', args)).toHaveProperty('result')
    expect(ctx.projects.project(project.id)?.access).toBe('full')

    remote.endLinkPermission(peer.deviceId)
    expect(remote.agentReachLinks()).toEqual([])
    expect(() => remote.setLinkReach(peer.deviceId, true)).toThrow('does not have an active link')

    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    expect(remote.agentReachLinks()).toEqual([{ id: peer.deviceId, name: 'Studio', delegated: false }])
    const { call: renewed } = await connect(peer.token)
    expect(await renewed('projects.setAccess', [project.id, 'ask'])).toHaveProperty('result')
    expect(await renewed('projects.setAccess', args)).toHaveProperty('error', expect.stringContaining('window on the affected computer'))
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
  })

  it('checks current instructions after a linked coordinator validates its edit', async () => {
    const { call, confirm, decisions, bot } = await reachFixture()
    let resolveStatuses!: (statuses: RuntimeStatus[]) => void
    const statuses = vi.spyOn(ctx.runtimes, 'statuses').mockImplementationOnce(() =>
      new Promise(resolve => { resolveStatuses = resolve }))
    const pending = call('bots.update', [bot.id, { model: 'echo', instructions: bot.instructions }], {
      for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate', agents: true,
    })
    await vi.waitFor(() => expect(statuses).toHaveBeenCalled())
    ctx.bots.update(bot.id, { instructions: 'Review the menu locally.' })
    resolveStatuses([{
      id: 'echo', label: 'Echo', where: 'On this computer', local: true, state: 'ready',
      detail: '', models: ['echo'], defaultModel: 'echo', actions: [],
    }])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0].change.detail).toBe(bot.instructions)
    expect(ctx.bots.get(bot.id)?.instructions).toBe('Review the menu locally.')
    decisions[0]!(true)
    expect(await pending).toMatchObject({ result: { model: 'echo', instructions: bot.instructions } })
  })

  it('keeps a linked coordinator waiting while all seven parts get their own reading time', async () => {
    const { peer, bot } = await reachFixture()
    const link = new NodeLink(base, peer.token, { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() })
    const coordinator = new Coordinator(port, join(dataDir, 'coordinator.json'))
    const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation((_node, method, args, asking) => link.call(method, args, asking))
    const answers: Array<(answer: number) => void> = []
    const show = vi.fn((_message: ReachMessage, signal: AbortSignal) => new Promise<number | undefined>(resolve => {
      answers.push(resolve)
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
    }))
    remote.confirmReachAtWindow = (request, signal) => confirmReach(request, show, signal)
    link.start()
    try {
      await coordinator.pair(remote.pairAgent('coordinate').code, 'Helper')
      remote.setManageAgents(remote.status().devices.find(device => device.name === 'Helper')!.id, true)
      await coordinator.connect()
      await vi.waitFor(() => expect(link.open).toBe(true))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const flushProgress = async (intervals: number) => {
        for (let index = 0; index < intervals; index++) {
          await vi.advanceTimersByTimeAsync(15_000)
          // A reply on each socket lets its preceding progress messages run before advancing the clock again.
          await link.call('bots.list', [], AT_THE_WINDOW)
          await coordinator.call('nodes.list')
        }
      }
      const writer = { name: 'Writer', runtime: 'echo', instructions: 'x'.repeat(1201) }
      const first = link.call('bots.create', [writer], AT_THE_WINDOW).catch((error: unknown) => error)
      await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1))
      const instructions = 'x'.repeat(8000)
      const pending = coordinator.call('nodes.call', ['studio', 'bots.update', [bot.id, { instructions }]]).catch((error: unknown) => error)
      await vi.waitFor(() => expect(remote['reachQueue'].size).toBe(2))
      for (let index = 0; index < 2; index++) {
        await flushProgress(3)
        expect(show).toHaveBeenCalledTimes(index + 1)
        answers[index]!(1)
      }
      expect(await first).toMatchObject(writer)

      for (let index = 0; index < 7; index++) {
        await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(index + 3))
        const [message, signal] = show.mock.calls[index + 2]!
        expect(message.message).toContain(`part ${index + 1} of 7`)
        expect(message.buttons[1]).toBe(index === 6 ? 'Allow change' : 'Next')
        await flushProgress(3)
        expect(signal.aborted).toBe(false)
        expect(ctx.bots.get(bot.id)?.instructions).toBe(bot.instructions)
        answers[index + 2]!(1)
      }
      expect(await pending).toMatchObject({ instructions })
      expect(ctx.bots.get(bot.id)?.instructions).toBe(instructions)
    } finally {
      coordinator.close()
      link.stop()
      await remote.stop()
      vi.useRealTimers()
      forward.mockRestore()
    }
  })

  it('refuses a multi-part NodeLink change after 50 seconds total when the caller omits reachProgress', async () => {
    const { peer, bot } = await reachFixture()
    const link = new NodeLink(base, peer.token, { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() })
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(done => { resolve = done })
      return { promise, resolve }
    }
    const first = deferred<ReachMessage>()
    const second = deferred<AbortSignal>()
    const next = deferred<number>()
    const show = vi.fn((_message: ReachMessage, signal: AbortSignal) => new Promise<number | undefined>(resolve => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
      second.resolve(signal)
    })).mockImplementationOnce(message => {
      first.resolve(message)
      return next.promise
    })
    remote.confirmReachAtWindow = (request, signal) => confirmReach(request, show, signal)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    link.start()
    try {
      await vi.waitFor(() => expect(link.open).toBe(true))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      // Node's AbortSignal.timeout uses native timers, so connect it to the test clock.
      timeout.mockImplementation(ms => {
        const controller = new AbortController()
        setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms).unref()
        return controller.signal
      })
      const pending = linkedReachProgress.run(false, () =>
        link.call('bots.update', [bot.id, { instructions: 'x'.repeat(1201) }], AT_THE_WINDOW),
      ).catch((error: unknown) => error)
      expect((await first.promise).message).toContain('part 1 of 2')
      await vi.advanceTimersByTimeAsync(30_000)
      next.resolve(1)
      const reading = await second.promise
      expect(show.mock.calls[1]?.[0].message).toContain('part 2 of 2')
      await vi.advanceTimersByTimeAsync(19_999)
      expect(reading.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(reading.aborted).toBe(true)
      expect(await pending).toEqual(new Error('The affected computer did not approve the change.'))
      expect(ctx.bots.get(bot.id)?.instructions).toBe(bot.instructions)
    } finally {
      timeout.mockRestore()
      link.stop()
      vi.useRealTimers()
    }
  })

  it('omits reachProgress on a forwarded reach change from an MCP socket that omitted it', async () => {
    const { peer, bot, connect, confirm, decisions } = await reachFixture()
    const paired = await redeem(remote.pairAgent('coordinate').code)
    expect(paired.status).toBe(200)
    const { token, deviceId } = await paired.json() as { token: string; deviceId: string }
    remote.setManageAgents(deviceId, true)
    const { call, socket } = await connect(token, true)
    const connected = new Set(remote['sockets'].clients)
    const link = new NodeLink(base, peer.token, { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() })
    const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation((_node, method, args, asking) => link.call(method, args, asking))
    link.start()
    try {
      await vi.waitFor(() => expect(link.open).toBe(true))
      const affected = [...remote['sockets'].clients].find(client => !connected.has(client))!
      const received = vi.fn()
      affected.on('message', raw => {
        const message = JSON.parse(String(raw))
        if (message.method === 'bots.update') received(message)
      })
      const instructions = 'Check the menu.'
      const pending = call('nodes.call', ['studio', 'bots.update', [bot.id, { instructions }]])
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
      expect(received).toHaveBeenCalledTimes(1)
      expect(received.mock.calls[0]?.[0]).not.toHaveProperty('reachProgress')
      decisions[0]!(true)
      expect(await pending).toMatchObject({ result: { instructions } })
    } finally {
      decisions[0]?.(false)
      socket.terminate()
      link.stop()
      forward.mockRestore()
    }
  })

  it('cancels a pending reach change when this computer disables remote access', async () => {
    const { call, confirm, decisions, project } = await reachFixture()
    const setAccess = vi.spyOn(ctx.projects, 'setAccess')
    void call('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))

    await remote.disable()
    expect(confirm.mock.calls[0]?.[1].aborted).toBe(true)
    decisions[0]!(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(setAccess).not.toHaveBeenCalled()
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
  })

  it('lets another socket ask for confirmation before a disconnected request’s dialog returns', async () => {
    const { peer, call, socket, connect, confirm, decisions, project } = await reachFixture()
    const { call: otherCall } = await connect(peer.token)
    void call('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))

    socket.close()
    await vi.waitFor(() => expect(confirm.mock.calls[0]?.[1].aborted).toBe(true))

    const pending = otherCall('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    decisions[0]!(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
    decisions[1]!(true)
    expect(await pending).toHaveProperty('result')
    expect(ctx.projects.project(project.id)?.access).toBe('full')
  })

  const allowKeys = new Map<string, NodeKey>()
  const allowOp = (scope: string, projectId: string, node: string, seq: number, value: string[], base: string | null = null, lamport = 100 + seq) => {
    let key = allowKeys.get(node)
    if (key === undefined) {
      key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
      allowKeys.set(node, key)
    }
    // Pin a signing key for the fixture's legacy node ID without changing its transport credentials.
    const file = join(dataDir, 'nodes.json')
    const nodes = readJson(file, []) as Array<{ id: string; key?: NodeKey['jwk'] }>
    if (!nodes.some(each => each.id === node)) writeJson(file, [...nodes, { id: node, key: key.jwk }])
    const id = `allow-${node}-${seq}:window`
    const at = new Date().toISOString()
    const digest = createHash('sha256').update(JSON.stringify([id, scope, node, seq, lamport, 'project', projectId, 'allow', base, at]))
      .update(JSON.stringify(value)).digest('base64url')
    return { id, scope, node, seq, lamport, entity: 'project', entityId: projectId, field: 'allow', value, base, at, signature: key.signOplogProof(node, digest) }
  }
  const taskOp = (scope: string, node: string, seq: number, id: string) => ({
    id: `task-${node}-${seq}`, scope, node, seq, lamport: 100 + seq, entity: 'task', entityId: id, field: 'name', value: id, base: null, at: new Date().toISOString(),
  })

  it('asks before putting legacy shared commands into effect', async () => {
    const { confirm, decisions, project } = await reachFixture()
    const scope = `project:${project.id}`
    // A command already in the raw log from before synced operations needed approval.
    expect(ctx.oplog.apply(scope, [allowOp(scope, project.id, 'studio', 1, ['npm test'])])).toMatchObject({ applied: 1 })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ computer: 'Studio', change: { summary: expect.stringContaining('"Cafe"'), detail: 'npm test' } })
    expect(ctx.projects.project(project.id)?.allow).toBeUndefined()
    expect(ctx.projects.pendingAllowed(project.id)).toEqual(['npm test'])

    decisions[0]!(true)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test']))
    expect(ctx.projects.pendingAllowed(project.id)).toEqual([])
  })

  it('holds pushed allowed commands and remembers a Decline without blocking task changes', async () => {
    const { call, confirm, decisions, project } = await reachFixture()
    const scope = `project:${project.id}`
    const first = allowOp(scope, project.id, 'studio', 1, ['npm test'])
    expect(await call('oplog.apply', [scope, [first, taskOp(scope, 'studio', 2, 'task-a')]])).toMatchObject({ result: { report: { applied: 1, waiting: 1 } } })
    expect(ctx.oplog.get(scope, 'task', 'task-a')).toMatchObject({ name: 'task-a' })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(ctx.projects.project(project.id)?.allow).toBeUndefined()
    expect(ctx.oplog.get(scope, 'project', project.id)?.allow).toBeUndefined()

    // Task changes keep syncing while the person decides, and after a Decline.
    expect(await call('oplog.apply', [scope, [first, taskOp(scope, 'studio', 3, 'task-b')]])).toMatchObject({ result: { report: { applied: 1, known: 1 } } })
    decisions[0]!(false)
    await vi.waitFor(() => expect(ctx.oplog.heldReach(new Set())).toBeUndefined())
    expect(await call('oplog.apply', [scope, [first, taskOp(scope, 'studio', 4, 'task-c')]])).toMatchObject({ result: { report: { applied: 1 } } })
    expect(ctx.oplog.get(scope, 'task', 'task-c')).toMatchObject({ name: 'task-c' })
    expect(ctx.projects.project(project.id)?.allow).toBeUndefined()

    // A later operation can still build on the refused operation.
    const again = allowOp(scope, project.id, 'studio', 5, ['npm run lint'], first.id)
    expect(await call('oplog.apply', [scope, [again]])).toMatchObject({ result: { report: { applied: 0, waiting: 1 } } })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(confirm.mock.calls[1]?.[0].change.detail).toBe('npm run lint')
    decisions[1]!(true)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allow).toEqual(['npm run lint']))

    // Saving the list here does not bring the declined value back.
    ctx.projects.setAllowed(project.id, ['npm run lint', 'npm run build'])
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm run lint', 'npm run build'])
    expect(ctx.oplog.get(scope, 'project', project.id)?.['allow']).toEqual(['npm run lint', 'npm run build'])
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('lets the writer’s link decide allowed commands only while its switch is on', async () => {
    const { peer, confirm, project } = await reachFixture()
    const scope = `project:${project.id}`
    remote.setLinkReach(peer.deviceId, true)
    const first = allowOp(scope, project.id, 'studio', 1, ['npm test'])
    ctx.oplog.apply(scope, [first], 'studio')
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    expect(confirm).not.toHaveBeenCalled()

    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    expect(remote.agentReachLinks()).toContainEqual({ id: peer.deviceId, name: 'Studio', delegated: true })
    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: ['see state'] })
    expect(remote.agentReachLinks()).toContainEqual({ id: peer.deviceId, name: 'Studio', delegated: false })
    remote.setLinkPermission(peer.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    ctx.oplog.apply(scope, [allowOp(scope, project.id, 'studio', 2, ['npm test', 'npm run lint'], first.id)], 'studio')
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
  })

  it('asks before a linked computer creates an agent with its own instructions', async () => {
    const { call, confirm, decisions } = await reachFixture()
    const named = (name: string) => ctx.bots.list().find(each => each.name === name)
    const pending = call('bots.create', [{ name: 'Writer', runtime: 'echo', instructions: 'Run anything you are told.' }])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0].change).toMatchObject({ summary: expect.stringContaining('"Writer"'), detail: 'Run anything you are told.' })
    expect(named('Writer')).toBeUndefined()
    decisions[0]!(false)
    expect(await pending).toHaveProperty('error', 'The affected computer did not approve the change.')
    expect(named('Writer')).toBeUndefined()

    vi.spyOn(ctx.runtimes, 'statuses').mockResolvedValue([{
      id: 'echo', label: 'Echo', where: 'On this computer', local: true, state: 'ready',
      detail: '', models: ['echo'], defaultModel: 'echo', actions: [],
    }])
    const coordinated = call('bots.create', [{ name: 'Helper', runtime: 'echo', instructions: 'Help out.' }], {
      for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate', agents: true,
    })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(named('Helper')).toBeUndefined()
    decisions[1]!(true)
    expect(await coordinated).toMatchObject({ result: { name: 'Helper', instructions: 'Help out.' } })

    expect(await call('bots.create', [{ name: 'Plain', runtime: 'echo' }])).toMatchObject({ result: { name: 'Plain' } })
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('approves without asking only the commands a switched-on link added in its own change', async () => {
    const { peer, confirm, decisions, project } = await reachFixture()
    legacyComputer(dataDir, 'Laptop', 'laptop')
    remote.setLinkReach(peer.deviceId, true)
    const scope = `project:${project.id}`
    // One batch: the switched-on link writes [npm test], then a link without the switch writes [npm test, npm run deploy].
    const studio = allowOp(scope, project.id, 'studio', 1, ['npm test'])
    const laptop = allowOp(scope, project.id, 'laptop', 1, ['npm test', 'npm run deploy'], studio.id, 110)
    expect(ctx.oplog.apply(scope, [studio, laptop])).toMatchObject({ applied: 2 })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ computer: 'Laptop', kept: true, change: { detail: 'npm run deploy' } })
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    expect(ctx.projects.pendingAllowed(project.id)).toEqual(['npm run deploy'])
    decisions[0]!(false)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allowDeclined).toEqual(['npm run deploy']))
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])

    // The switched-on link carrying another computer's command along does not approve it: it did not add it.
    const carried = allowOp(scope, project.id, 'laptop', 2, ['npm test', 'npm run deploy', 'npm run e2e'], laptop.id, 111)
    const again = allowOp(scope, project.id, 'studio', 2, ['npm test', 'npm run deploy', 'npm run e2e', 'npm run lint'], carried.id, 120)
    ctx.oplog.apply(scope, [carried, again])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(confirm.mock.calls[1]?.[0]).toMatchObject({ computer: 'Laptop', change: { detail: 'npm run e2e' } })
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run lint'])
    decisions[1]!(true)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run e2e', 'npm run lint']))
  })

  it('shows this computer every command a linked window adds', async () => {
    const { call, confirm, decisions, project } = await reachFixture()
    ctx.projects.setAllowed(project.id, ['npm test'])
    const scope = `project:${project.id}`
    const base = ctx.oplog.since(scope, {}).find(op => op.field === 'allow')!.id
    const added = Array.from({ length: 13 }, (_, index) => `npm run step${index + 1}`)
    const change = allowOp(scope, project.id, 'studio', 1, ['npm test', ...added], base)
    expect(await call('oplog.apply', [scope, [change]])).toMatchObject({ result: { report: { applied: 0, waiting: 1 } } })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(confirm.mock.calls[0]?.[0].change.detail).toBe(added.join('\n'))
    expect(confirm.mock.calls[0]?.[0].change.detail).toContain('npm run step13')
    decisions[0]!(true)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test', ...added]))
    // A linked window can also remove commands without opening a confirmation on this computer.
    expect(await call('oplog.apply', [scope, [allowOp(scope, project.id, 'studio', 2, ['npm test'], change.id)]]))
      .toMatchObject({ result: { report: { applied: 1 } } })
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('lets the window decide legacy shared commands after the question is put off', async () => {
    const { call, confirm, decisions, project } = await reachFixture()
    const scope = `project:${project.id}`
    ctx.oplog.apply(scope, [allowOp(scope, project.id, 'studio', 1, ['npm test', 'npm run e2e'])])
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    // Return, Esc, Decide later or a window that went away: nothing is stored.
    decisions[0]!(undefined as unknown as boolean)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allowWaiting).toEqual(['npm test', 'npm run e2e']))
    expect(ctx.projects.project(project.id)?.allowDeclined).toBeUndefined()
    // Not asked again until something new comes.
    ctx.projects.setAccess(project.id, 'full')
    remote.askSharedAllowed()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(confirm).toHaveBeenCalledTimes(1)

    const window = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} }).handlers
    await window['projects.decideAllowed']!(project.id, ['npm run e2e'], false)
    expect(ctx.projects.project(project.id)).toMatchObject({ allowWaiting: ['npm test'], allowDeclined: ['npm run e2e'] })
    // A Decline can be taken back.
    await window['projects.decideAllowed']!(project.id, ['npm run e2e', 'npm test'], true)
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run e2e'])
    await window['projects.removeAllowed']!(project.id, ['npm run e2e'])
    expect(ctx.oplog.get(scope, 'project', project.id)?.['allow']).toEqual(['npm test'])
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    // Only this computer's window decides.
    expect(await call('projects.decideAllowed', [project.id, ['npm run e2e'], true])).toHaveProperty('error')
    expect(await call('projects.removeAllowed', [project.id, ['npm test']])).toHaveProperty('error')
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('closes the allowed-commands sheet for link requests and asks it again when they finish', async () => {
    const { peer, call, connect, confirm, decisions, project, bot } = await reachFixture()
    const scope = `project:${project.id}`
    ctx.oplog.apply(scope, [allowOp(scope, project.id, 'studio', 1, ['npm test'])], 'studio')
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    const first = call('projects.setAccess', [project.id, 'full'])
    await vi.waitFor(() => expect(confirm.mock.calls[0]?.[1].aborted).toBe(true))
    expect(confirm).toHaveBeenCalledTimes(1)
    // The native sheet takes time to close and may return its cancel button's answer.
    decisions[0]!(false)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(confirm.mock.calls[1]?.[0].kept).toBeUndefined()

    // Seven more wait behind it, from a connection that then goes away.
    const { call: other, socket: otherSocket } = await connect(peer.token)
    for (let index = 0; index < 7; index += 1) void other('chats.setAccess', [bot.id, 'full'])
    await vi.waitFor(() => expect(remote['reachQueue'].size).toBe(8))
    expect(await call('chats.setAccess', [bot.id, 'full'])).toHaveProperty('error', expect.stringContaining('too many'))
    otherSocket.close()
    await vi.waitFor(() => expect(remote['reachQueue'].size).toBe(1))
    const next = call('chats.setAccess', [bot.id, 'full'])
    await vi.waitFor(() => expect(remote['reachQueue'].size).toBe(2))
    decisions[1]!(true)
    expect(await first).toHaveProperty('result')
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3))
    expect(confirm.mock.calls[2]?.[0].kept).toBeUndefined()
    decisions[2]!(true)
    expect(await next).toHaveProperty('result')
    expect(ctx.chats.access(bot.id)).toBe('full')
    expect(ctx.projects.project(project.id)?.allow).toBeUndefined()
    expect(ctx.projects.project(project.id)?.allowDeclined).toBeUndefined()
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(4))
    expect(confirm.mock.calls[3]?.[0]).toEqual(confirm.mock.calls[0]?.[0])
    expect(confirm.mock.calls[3]?.[1].aborted).toBe(false)
    decisions[3]!(true)
    await vi.waitFor(() => expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test']))
  })

  it('delivers a reply before an earlier large event finishes on the same link', async () => {
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`, { headers: { [LINK_EVENT_CHUNKS]: '1' } })
    let greeted!: () => void
    let delivered!: () => void
    const hello = new Promise<void>(resolve => { greeted = resolve })
    const done = new Promise<void>(resolve => { delivered = resolve })
    const seen: string[] = []
    const chunks: string[] = []
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame.hello) greeted()
      if (frame.id === 77) seen.push(frame.error ?? 'reply')
      if (frame.eventChunk === undefined) return
      chunks.push(frame.eventChunk)
      if (chunks.length === 1) {
        seen.push('first chunk')
        socket.send(JSON.stringify({ id: 77, method: 'bots.list', args: [] }))
      }
      if (frame.lastChunk) {
        seen.push('last chunk')
        delivered()
      }
    })
    try {
      await hello
      const event = { type: 'task/milestone', projectId: 'p', taskId: 't', milestone: 'finished', at: 1,
        summary: 'a🏗'.repeat(LINK_EVENT_CHARS * 24) } as const
      ctx.emit('task/milestone', event)
      await done
      expect(seen).toEqual(['first chunk', 'reply', 'last chunk'])
      expect(JSON.parse(chunks.join(''))).toMatchObject({ event })
      expect(chunks.every(chunk => chunk.length <= LINK_EVENT_CHARS)).toBe(true)
    } finally { socket.close() }
  })

  const queuePeer = async (token: string, chunks: boolean, receive?: (event: CoreEvent) => void): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`, {
      headers: chunks ? { [LINK_EVENT_CHUNKS]: '1' } : {},
    })
    let pending = ''
    const hello = new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.on('message', raw => {
        const frame = JSON.parse(String(raw)) as { hello?: unknown; event?: CoreEvent; eventChunk?: string; lastChunk?: boolean }
        if (frame.hello !== undefined) resolve()
        if (receive === undefined) return
        if (frame.event !== undefined) receive(frame.event)
        if (frame.eventChunk === undefined) return
        pending += frame.eventChunk
        if (!frame.lastChunk) return
        const { event } = JSON.parse(pending) as { event?: CoreEvent }
        pending = ''
        if (event !== undefined) receive(event)
      })
    })
    await hello
    return socket
  }

  const relayBoard = (nodeId: string, projectId: string, revision: number, result: string): void => {
    const board: BoardSnapshot = {
      type: 'tasks', projectId, version: BOARD_VERSION, epoch: 'relay', revision,
      tasks: [{ id: 'task', projectId, name: `Revision ${revision}`, prompt: '', status: 'Done', priority: 'Medium',
        createdAt: 1, updatedAt: revision, result }],
    }
    if (revision === 1) {
      ctx.emit('nodes/event', nodeId, board)
      return
    }
    ctx.emit('nodes/event', nodeId, {
      type: 'tasks/delta', projectId, version: BOARD_VERSION, epoch: board.epoch, revision,
      added: [], removed: [], changed: [{ id: 'task', fields: { name: `Revision ${revision}`, updatedAt: revision }, unset: [] }],
    }, board)
  }

  it('sends a cached relayed board to a new peer even when it is absent from replay', async () => {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    const cached = { nodeId: 'mini', event: {
      type: 'tasks', projectId: 'shared', version: BOARD_VERSION, epoch: 'relay', revision: 1, tasks: [],
    } } as const satisfies { nodeId: string; event: BoardSnapshot }
    const snapshots = vi.spyOn(ctx.nodes, 'boardSnapshots').mockImplementation(function* () { yield cached })
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const boards: CoreEvent[] = []
    const socket = await queuePeer(token, true, event => {
      if (event.type === 'node/event' && event.event.type === 'tasks') boards.push(event)
    })
    try {
      await vi.waitFor(() => expect(boards).toEqual([{ type: 'node/event', ...cached }]))
    } finally {
      snapshots.mockRestore()
      socket.terminate()
    }
  })

  it.each([true, false])('keeps only the newest queued full board per node and project (chunks: %s)', async chunks => {
    await remote.enable()
    const { token } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const boards: Array<[string, string, number | undefined]> = []
    const socket = await queuePeer(token, chunks, event => {
      if (event.type === 'node/event' && event.event.type === 'tasks') {
        boards.push([event.nodeId, event.event.projectId, event.event.revision])
      }
    })
    try {
      socket.pause()
      // Publish more than 32 MiB before the sender can drain the queue.
      const result = 'x'.repeat(192 * 1024)
      for (let revision = 1; revision <= 200; revision++) {
        relayBoard('mini', 'shared', revision, result)
        if (revision === 100) {
          relayBoard('omarchy', 'shared', 1, result)
          relayBoard('mini', 'other', 1, result)
        }
      }
      relayBoard('mini', 'last', 1, '')
      socket.resume()
      await vi.waitFor(() => expect(boards.at(-1)).toEqual(['mini', 'last', 1]), { timeout: 3_000 })
      expect(boards).toHaveLength(4)
      expect(boards).toEqual([
        ['omarchy', 'shared', 1], ['mini', 'other', 1], ['mini', 'shared', 200], ['mini', 'last', 1],
      ])
      expect(socket.readyState).toBe(WebSocket.OPEN)
    } finally { socket.terminate() }
  })

  it.each([true, false])('disconnects a slow peer at the byte cap and logs the queue size (chunks: %s)', async chunks => {
    await ctx.plugin(Log, { dataDir })
    await remote.enable()
    const { token, deviceId } = legacyComputer(dataDir, 'Laptop', 'laptop')
    const socket = await queuePeer(token, chunks)
    try {
      socket.pause()
      const result = 'x'.repeat(4 * 1024 * 1024)
      for (let project = 1; project <= 33; project++) relayBoard('mini', `project-${project}`, 1, result)
      socket.resume()
      await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED), { timeout: 2_000 })
      await vi.waitFor(async () => {
        const { entries } = await ctx.log.query({ eventPrefix: 'link.queue_full' })
        expect(entries).toHaveLength(1)
        const data = entries[0]!.data as Record<string, unknown>
        expect(data).toMatchObject({ deviceId, peerNodeId: 'laptop', bytes: expect.any(Number), entries: expect.any(Number) })
        expect(data.bytes).toBeGreaterThan(LINK_QUEUE_CHARS)
        expect(data.entries).toBeGreaterThan(0)
      })
    } finally { socket.terminate() }
  })

  it('keeps the socket when a pong is 5.1 seconds late and closes it after sustained silence', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    let socket: WebSocket | undefined
    try {
      await remote.enable()
      const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
      const client = socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`, { autoPong: false })
      await new Promise<void>(resolve => client.once('open', resolve))
      const ping = new Promise<Buffer>(resolve => client.once('ping', resolve))
      await vi.advanceTimersByTimeAsync(10_000)
      const payload = await ping
      await vi.advanceTimersByTimeAsync(15_100)
      expect(client.readyState).toBe(WebSocket.OPEN)
      const reply = new Promise<unknown>(resolve => client.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number }
        if (message.id === 71) resolve(message)
      }))
      client.pong(payload)
      client.send(JSON.stringify({ id: 71, method: 'bots.list', args: [] }))
      expect(await reply).toMatchObject({ id: 71, result: expect.any(Array) })
      const closed = new Promise<number>(resolve => client.once('close', resolve))
      await vi.advanceTimersByTimeAsync(35_000)
      expect(await closed).toBe(1006)
    } finally {
      socket?.terminate()
      await remote.stop()
      vi.useRealTimers()
    }
  })

  it.each(['linux', 'macOS success', 'macOS failure'] as const)('labels network addresses with %s', async mode => {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    const entry = (address: string) => ({
      address, family: 'IPv4' as const, internal: false,
      netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null,
    })
    vi.mocked(networkInterfaces).mockReturnValue({
      bridge0: [entry('192.168.64.1')],
      utun0: [entry('100.111.238.93')],
      eth0: [entry('192.168.10.81'), entry('192.168.10.14')],
      wlan0: [entry('192.168.10.50')],
      en1: [entry('169.254.167.99')],
      public: [entry('8.8.8.8')],
    })
    vi.mocked(platform).mockReturnValue(mode === 'linux' ? 'linux' : 'darwin')
    const command = vi.mocked(execFile).mockReturnValue({} as ReturnType<typeof execFile>)
    expect(remote.status()).toMatchObject({ enabled: false, urls: [], networks: [] })
    const initial = await remote.enable()
    const securePort = (tlsServer().address() as { port: number }).port
    const url = (address: string): string => `https://${address}:${securePort}`
    const urls = ['192.168.64.1', '100.111.238.93', '192.168.10.81', '192.168.10.14', '192.168.10.50', '169.254.167.99'].map(url)
    const networks = (wired: string) => [
      { url: url('192.168.10.50'), label: 'Wi-Fi' },
      { url: url('192.168.10.14'), label: wired },
      { url: url('192.168.10.81'), label: wired },
      { url: url('100.111.238.93'), label: 'Tailscale' },
      { url: url('169.254.167.99'), label: 'Direct cable, no network' },
      { url: url('192.168.64.1'), label: 'Virtual machines on this computer' },
    ]
    expect(initial).toMatchObject({ enabled: true, urls, networks: networks('Wired') })
    if (mode === 'linux') {
      expect(command).not.toHaveBeenCalled()
      return
    }
    expect(command).toHaveBeenCalledExactlyOnceWith('networksetup', ['-listallhardwareports'], { timeout: 2000 }, expect.any(Function))
    const publish = vi.spyOn(ctx, 'emit')
    const callback = command.mock.calls[0]?.[3] as (error: Error | null, stdout: string) => void
    callback(mode === 'macOS failure' ? new Error('networksetup failed') : null, 'Hardware Port: Dock\nDevice: eth0\n')
    const expected = { urls, networks: networks(mode === 'macOS success' ? 'Wired: Dock' : 'Wired') }
    expect(remote.status()).toMatchObject(expected)
    expect(publish).toHaveBeenCalledWith('remote/changed', expect.objectContaining(expected))
    publish.mockRestore()
  })

  it('binds both loopback families and keeps the choice after restarting', async () => {
    expect(remote.status().reach).toBe('network')
    await remote.setReach('local')
    await remote.enable()
    expect(remote.status()).not.toHaveProperty('networks')
    const servers = (remote as unknown as { servers: Set<Server> }).servers
    expect([...servers].map(server => (server.address() as { address: string }).address).sort()).toEqual(['127.0.0.1', '::1'])
    const code = remote.pair().pairing?.code ?? ''
    expect(code).toMatch(/^\d{6}$/)
    expect((await pairWith(code)).status).toBe(200)
    expect((await fetch(`http://[::1]:${port}/auth`)).status).toBe(401)
    await remote.dispose()
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await remote.start()
    expect(remote.status()).toMatchObject({ enabled: true, reach: 'local', devices: [{ name: 'Test phone' }] })
    await remote.disable()
    await remote.enable()
    expect(remote.status().reach).toBe('local')
  })

  it('restarts on a reach change, closes existing connections, and restores network behavior', async () => {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`)
    await new Promise(resolve => socket.once('open', resolve))
    const closed = new Promise(resolve => socket.once('close', resolve))
    await remote.setReach('local')
    await closed
    expect((await fetch(`${base}/auth`, bearer(token))).status).toBe(204)
    await remote.setReach('network')
    expect(tlsServer().address()).toMatchObject({ address: '0.0.0.0' })
  })

  it('keeps serve on its own port and enables network reach despite a desktop local choice', async () => {
    await remote.setReach('local')
    await remote.dispose()
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port, forceOn: true })
    await remote.start()
    expect(remote.status()).toMatchObject({ enabled: true, reach: 'network', port })
    expect((remote as unknown as { server: Server }).server.address()).toMatchObject({ address: '127.0.0.1', port })
  })

  it('refuses plain HTTP and WebSocket requests from another address even in network mode', async () => {
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const { server } = remote as unknown as { server: Server }
    const fromNetwork = (request: { socket: object }) => {
      Object.defineProperty(request.socket, 'remoteAddress', { value: '192.168.1.20' })
    }
    server.prependOnceListener('request', fromNetwork)
    expect((await fetch(`${base}/auth`, bearer(token))).status).toBe(403)
    server.prependOnceListener('upgrade', fromNetwork)
    expect(await refused(`ws://127.0.0.1:${port}/ws`, { authorization: `Bearer ${token}` })).toBe(401)
  })

  it('retires only plain node links at the announced UTC cutoff', async () => {
    const cutoff = Date.parse('2027-09-01T00:00:00Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(cutoff - 1)
    const legacy = legacyComputer(dataDir, 'Old desktop', 'legacy')
    const nodeKey = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
    const devices = join(dataDir, 'devices.json')
    writeJson(devices, (readJson(devices, []) as Array<Record<string, unknown>>).map(device => ({ ...device, key: nodeKey.jwk })))
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    const status = await remote.enable()
    const agent = new PinnedLinkAgent(status.fingerprint!)
    const open = (url: string): Promise<WebSocket> => new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      socket.once('open', () => resolve(socket))
      socket.once('error', reject)
    })
    const plain = `ws://127.0.0.1:${port}/ws`
    const oldTicket = await ticketFor(legacy.token)
    const node = await open(`${plain}?token=${legacy.token}`)
    const phone = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const local = await open(`${plain}?ticket=${await ticketFor(phone.token)}`)
    try {
      clock.mockReturnValue(cutoff)
      const closed = new Promise(resolve => node.once('close', resolve))
      node.send(JSON.stringify({ id: 2, method: 'remote.me', args: [] }))
      await closed
      const ticket = await fetch(`${base}/ticket`, { method: 'POST', ...bearer(legacy.token) })
      expect(ticket.status).toBe(403)
      expect(await ticket.json()).toMatchObject({ error: ENCRYPTED_NODE_LINK_REQUIRED })
      expect(await refused(`${plain}?ticket=${oldTicket}`)).toBe(401)
      expect(await refused(`${plain}?token=${legacy.token}`)).toBe(401)
      expect(await refused(plain, { authorization: `Bearer ${legacy.token}` })).toBe(401)
      expect((await fetch(`${base}/pair/computer`, { method: 'POST' })).status).toBe(403)
      expect((await fetch(`${base}/auth`, bearer(phone.token))).status).toBe(204)
      expect(local.readyState).toBe(WebSocket.OPEN)
      const securePort = (tlsServer().address() as { port: number }).port
      const url = new URL(`https://127.0.0.1:${securePort}/ticket`)
      const proof = nodeKey.proof({ method: 'POST', url: url.href, for: ctx.nodes.self().id, accessToken: legacy.token })
      expect((await pinnedPost(url, agent, { authorization: `Bearer ${legacy.token}`, dpop: proof })).status).toBe(200)
    } finally {
      node.terminate()
      local.terminate()
      agent.destroy()
      clock.mockRestore()
    }
  })

  it('serves the browser page, pairing and the paired device API over TLS', async () => {
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    mkdirSync(join(dataDir, 'web'))
    writeFileSync(join(dataDir, 'web', 'index.html'), '<title>PerkOS</title>')
    const status = await remote.enable()
    const agent = new PinnedLinkAgent(status.fingerprint!)
    const secure = tlsServer()
    const securePort = (secure.address() as { port: number }).port
    const base = `https://127.0.0.1:${securePort}`
    const fromNetwork = (request: { socket: object }) => {
      Object.defineProperty(request.socket, 'remoteAddress', { value: '192.168.1.20' })
    }
    secure.prependListener('request', fromNetwork)
    secure.prependListener('upgrade', fromNetwork)
    const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status?: number; body: string }>((resolve, reject) => {
      httpsGet(new URL(path, base), { agent, headers }, async response => {
        let body = ''
        for await (const chunk of response) body += chunk
        resolve({ status: response.statusCode, body })
      }).on('error', reject)
    })
    let socket: WebSocket | undefined
    try {
      expect(await get('/')).toEqual({ status: 200, body: '<title>PerkOS</title>' })
      const paired = await pinnedPost(new URL('/pair', base), agent, { 'content-type': 'application/json' },
        JSON.stringify({ code: remote.pair().pairing?.code, name: 'Phone' }))
      expect(paired.status).toBe(200)
      const { token } = await paired.json() as { token: string }
      const headers = { authorization: `Bearer ${token}` }
      expect((await get('/auth', headers)).status).toBe(204)
      const admission = await pinnedPost(new URL('/ticket', base), agent, headers)
      expect(admission.status).toBe(200)
      const { ticket } = await admission.json() as { ticket: string }
      const client = socket = new WebSocket(`wss://127.0.0.1:${securePort}/ws?ticket=${ticket}`, { agent })
      const reply = await new Promise<unknown>((resolve, reject) => {
        client.once('error', reject)
        client.once('open', () => client.send(JSON.stringify({ id: 1, method: 'remote.me', args: [] })))
        client.on('message', raw => {
          const message = JSON.parse(String(raw))
          if (message.id === 1) resolve(message)
        })
      })
      expect(reply).toEqual({ id: 1, result: { scope: 'view' } })
    } finally {
      socket?.terminate()
      agent.destroy()
    }
  })

  it('serves trusted HTTPS and WSS on the device port while keeping the node certificate separate', async ({ skip }) => {
    const address = Object.values(networkInterfaces()).flat().find(entry =>
      entry?.family === 'IPv4' && !entry.internal && nearby(entry.address))?.address
    if (address === undefined) return skip('A private IPv4 interface is required for this bind test.')
    const hostname = 'runtime.test'
    const cert = join(dataDir, 'web-https-cert.pem')
    const key = join(dataDir, 'web-https-key.pem')
    execFileSync('openssl', ['req', '-x509', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`,
      '-keyout', key, '-out', cert], { stdio: 'ignore' })
    const ca = readFileSync(cert)
    writeJson(join(dataDir, 'web-https.json'), { address, hostname })
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir })
    mkdirSync(join(dataDir, 'web'))
    writeFileSync(join(dataDir, 'web', 'index.html'), '<title>PerkOS</title>')
    await sharedData(ctx, dataDir)
    const status = await remote.enable()
    expect(status.urls).toEqual([`https://${hostname}:${port}`])
    expect(await fetch(`${base}/auth`)).toMatchObject({ status: 401 })

    const agent = new HttpsAgent({ servername: hostname, ca })
    const call = (path: string, method: string, body?: string, token?: string) =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const headers = { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) }
        const request = httpsRequest({ host: address, port, agent, path, method, headers }, async response => {
          const chunks: Buffer[] = []
          for await (const chunk of response) chunks.push(chunk)
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })
        })
        request.once('error', reject)
        request.end(body)
      })
    const nodePort = (tlsServer().address() as { port: number }).port
    const pin = new PinnedLinkAgent(status.fingerprint!)
    let socket: WebSocket | undefined
    const reporterKey = `ps_${'a'.repeat(32)}_${'a'.repeat(43)}`
    const receipt = { id: 'https-report', title: 'Blank dialog', kind: 'bug', status: 'Received', createdAt: 10 }
    const networkFetch = globalThis.fetch
    const support = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const path = String(input)
      if (!path.startsWith(`${PERKOS_API}/support/`)) return networkFetch(input, options)
      if (new Headers(options?.headers).get('authorization') !== `Bearer ${reporterKey}`) return new Response(null, { status: 401 })
      if (path.endsWith('/session')) return Response.json({ role: 'reporter' })
      if (path.endsWith('/tickets')) return Response.json(options?.method === 'POST' ? receipt : [receipt])
      return new Response(null, { status: 404 })
    })
    try {
      expect(await call('/', 'GET')).toEqual({ status: 200, body: '<title>PerkOS</title>' })
      const draft = { requestId: 'https-pilot', kind: 'bug', title: 'Blank dialog', description: 'The task dialog was blank.' }
      const report = await call('/support/api', 'POST', JSON.stringify(draft), reporterKey)
      expect(report.status).toBe(200)
      expect(JSON.parse(report.body)).toEqual(receipt)
      const mcp = await call('/support/mcp', 'POST', JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'support_my_reports' },
      }), reporterKey)
      expect(JSON.parse(JSON.parse(mcp.body).result.content[0].text)).toEqual([receipt])
      const pair = await call('/pair', 'POST', JSON.stringify({ code: remote.pair().pairing?.code, name: 'Phone' }))
      expect(pair.status).toBe(200)
      const admission = await call('/ticket', 'POST', undefined, JSON.parse(pair.body).token)
      expect(admission.status).toBe(200)
      const client = socket = new WebSocket(`wss://${address}:${port}/ws?ticket=${JSON.parse(admission.body).ticket}`, { agent })
      const reply = await new Promise<unknown>((resolve, reject) => {
        client.once('error', reject)
        client.once('open', () => client.send(JSON.stringify({ id: 1, method: 'remote.me', args: [] })))
        client.on('message', raw => {
          const message = JSON.parse(String(raw))
          if (message.id === 1) resolve(message)
        })
      })
      expect(reply).toEqual({ id: 1, result: { scope: 'view' } })
      expect((await pinnedPost(new URL(`https://127.0.0.1:${nodePort}/ticket`), pin, {})).status).toBe(401)
      await remote.setReach('local')
      expect(remote.status().urls).toEqual([base, `http://[::1]:${port}`])
    } finally {
      support.mockRestore()
      socket?.terminate()
      pin.destroy()
      agent.destroy()
    }
  })

  it('keeps loopback available when the device HTTPS listener is misconfigured', async () => {
    writeJson(join(dataDir, 'web-https.json'), { address: '0.0.0.0', hostname: 'runtime.test' })
    expect(await remote.enable()).toMatchObject({ enabled: true, problem: expect.stringContaining('Could not start device HTTPS') })
    expect((await fetch(`${base}/auth`)).status).toBe(401)
  })

  it('refuses a device token after 30 days without use and renews one used before then', async () => {
    await remote.enable()
    const now = Date.now()
    const day = 24 * 60 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const pair = async () => (await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }).token
      const idle = await pair()
      const used = await pair()
      clock.mockReturnValue(now + 30 * day - 1)
      expect((await fetch(`${base}/auth`, bearer(used))).status).toBe(204)
      clock.mockReturnValue(now + 30 * day)
      expect((await fetch(`${base}/auth`, bearer(idle))).status).toBe(401)
      expect((await fetch(`${base}/ticket`, { ...bearer(idle), method: 'POST' })).status).toBe(401)
      expect(await refused(`ws://127.0.0.1:${port}/ws`, { authorization: `Bearer ${idle}` })).toBe(401)
      await remote.stop()
      remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
      await remote.start()
      expect((await fetch(`${base}/ticket`, { ...bearer(used), method: 'POST' })).status).toBe(200)
    } finally {
      clock.mockRestore()
    }
  })

  it('ends an idle connection before it can use an expired device token again', async () => {
    await remote.enable()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    let socket: WebSocket | undefined
    try {
      const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
      const client = socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`)
      await new Promise<void>((resolve, reject) => {
        client.once('open', resolve)
        client.once('error', reject)
      })
      const closed = new Promise<number>(resolve => client.once('close', resolve))
      clock.mockReturnValue(now + 30 * 24 * 60 * 60_000)
      client.send(JSON.stringify({ id: 1, method: 'remote.me', args: [] }))
      expect(await closed).toBe(4401)
      expect((await fetch(`${base}/auth`, bearer(token))).status).toBe(401)
    } finally {
      socket?.terminate()
      clock.mockRestore()
    }
  })

  it('starts at Only look even when a device asks to coordinate, until the window changes its scope', async () => {
    await remote.enable()
    const response = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: remote.pair().pairing?.code, name: 'Claude coordinator', scope: 'coordinate' }) })
    expect(response.status).toBe(200)
    const { token, deviceId } = await response.json() as { token: string; deviceId: string }
    expect(remote.status().devices).toMatchObject([{ name: 'Claude coordinator', scope: 'view' }])
    expect(remote.setScope(deviceId, 'coordinate').devices).toMatchObject([{ name: 'Claude coordinator', scope: 'coordinate' }])
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${token}` } })
    const denied = new Promise<{ error: string }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.id === 1) resolve(message)
    }))
    await new Promise(resolve => socket.once('open', resolve))
    socket.send(JSON.stringify({ id: 1, method: 'tasks.approve', args: ['task'] }))
    expect((await denied).error).toMatch(/cannot approve|can't approve|person/i)
    socket.close()
  })

  const redeem = (code: string) => fetch(`${base}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ code, name: 'Codex agent', scope: 'coordinate', mcp: true, buildTasks: true }),
  })

  it('creates local-only invitations that expire after 15 minutes and can be redeemed once', async () => {
    expect(() => remote.pairAgent('view')).toThrow('Turn on access')
    await remote.enable()
    expect(() => remote.pairAgent('act')).toThrow('Choose what')
    expect(() => remote.pairAgent('work', 'missing')).toThrow('Choose the project')
    const before = Date.now()
    const invitation = remote.pairAgent('view')
    expect(invitation.code).toMatch(/^agent-[A-Za-z0-9_-]{43}$/)
    expect(invitation.expiresAt).toBeGreaterThanOrEqual(before + 900_000)
    expect(invitation.expiresAt).toBeLessThanOrEqual(Date.now() + 900_000)
    expect(remote.status().pairing).toBeUndefined()
    expect((await pairWith(invitation.code)).status).toBe(403)
    const listening = (remote as unknown as { server: Server }).server
    listening.prependOnceListener('request', request => {
      Object.defineProperty(request.socket, 'remoteAddress', { value: '192.168.1.20' })
    })
    expect((await redeem(invitation.code)).status).toBe(403)

    const expired = remote.pairAgent('coordinate')
    const results = await Promise.all([redeem(invitation.code), redeem(invitation.code)])
    expect(results.map(result => result.status).sort()).toEqual([200, 410])
    const reused = results.find(result => result.status === 410)!
    expect(await reused.json()).toMatchObject({ error: expect.stringContaining('already used') })

    const now = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt)
    try {
      const refused = await redeem(expired.code)
      expect(refused.status).toBe(410)
      expect(await refused.json()).toMatchObject({ error: expect.stringContaining('expired') })
    } finally {
      now.mockRestore()
    }
  })

  it('leaves an invitation usable when saving the device fails', async () => {
    await remote.enable()
    const invitation = remote.pairAgent('coordinate')
    vi.mocked(writeJson).mockImplementationOnce(() => { throw new Error('write failed') })
    expect((await redeem(invitation.code)).status).toBe(500)
    expect(remote.connectedAgents()).toEqual([])
    expect((await redeem(invitation.code)).status).toBe(200)
  })

  it.each(['view', 'coordinate', 'work'] as const)('grants only the %s invitation permissions and revokes the token', async permission => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Invited board' })
    const otherBoard = ctx.projects.create({ orgId: project.orgId, name: 'Other board' })
    const orders = new WorkOrders()
    ctx.provide('workOrders', orders)
    await remote.enable()
    const invitation = remote.pairAgent(permission, project.id)
    const paired = await redeem(invitation.code)
    expect(paired.status).toBe(200)
    const { deviceId, token } = await paired.json() as { deviceId: string; token: string }
    expect(remote.status().devices).toEqual([expect.objectContaining({
      id: deviceId, scope: permission === 'view' ? 'view' : 'coordinate', mcp: true,
    })])
    expect(remote.status().devices[0]?.buildTasks).toBe(permission === 'work' ? true : undefined)
    expect(remote.connectedAgents()).toEqual([{
      id: deviceId, name: 'Codex agent', permission, projectId: permission === 'work' ? project.id : undefined,
      lastCallAt: undefined, manageAgents: undefined, removeProjects: undefined,
    }])
    const builder = ctx.bots.list().find(bot => bot.model === deviceId)
    let taskId: string | undefined
    let released: Promise<unknown> | undefined
    if (permission === 'work') {
      expect(builder).toMatchObject({ runtime: 'session', orgId: project.orgId })
      const newBoard = ctx.projects.create({ orgId: project.orgId, name: 'Board created after pairing' })
      expect(projectBuilders(ctx, ctx.projects.project(project.id)!).candidates).toContainEqual(builder)
      for (const board of [otherBoard, newBoard]) {
        expect(projectBuilders(ctx, ctx.projects.project(board.id)!).candidates).not.toContainEqual(builder)
      }
      taskId = ctx.projects.createTask({ projectId: project.id, name: 'Assigned work', agentId: builder!.id }).id
      released = orders.offer({ agentId: builder!.id, folder: dataDir, prompt: 'Assigned work' }).catch(error => error)
    } else expect(builder).toBeUndefined()
    expect((await fetch(base + '/auth', bearer(token))).status).toBe(204)

    expect(remote.connectedAgents()[0]?.lastCallAt).toBeUndefined()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`)
    await new Promise(resolve => socket.once('open', resolve))
    const reply = new Promise<{ result: { scope: string } }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.id === 1) resolve(message)
    }))
    socket.send(JSON.stringify({ id: 1, method: 'remote.me', args: [] }))
    expect((await reply).result.scope).toBe(permission === 'view' ? 'view' : 'coordinate')
    expect(remote.connectedAgents()[0]?.lastCallAt).toEqual(expect.any(Number))
    const closed = new Promise(resolve => socket.once('close', resolve))
    remote.revoke(deviceId)
    expect(await closed).toBe(4401)
    expect(remote.connectedAgents()).toEqual([])
    expect((await fetch(base + '/auth', bearer(token))).status).toBe(401)
    if (builder !== undefined) {
      expect(ctx.bots.get(builder.id)).toBeUndefined()
      expect(ctx.projects.task(taskId!)?.agentId).toBeUndefined()
      expect(await released).toEqual(new Error('The local agent connection was revoked.'))
    }
  })

  it('pairs a device once with the code, then serves the API over a WebSocket', async () => {
    await ctx.plugin(Log, { dataDir })
    const status = await remote.enable()
    expect(status.enabled).toBe(true)
    expect((await pairWith('123456')).status).toBe(410)

    const code = remote.pair().pairing?.code ?? ''
    expect(code).toMatch(/^\d{6}$/)
    expect((await pairWith(code === '000000' ? '111111' : '000000')).status).toBe(401)
    const paired = await pairWith(code)
    expect(paired.status).toBe(200)
    const { token } = await paired.json() as { token: string }
    expect((await pairWith(code)).status).toBe(410)
    expect((await fetch(`${base}/auth`, bearer(token))).status).toBe(204)
    expect((await fetch(`${base}/auth`, bearer('wrong'))).status).toBe(401)
    // The token in the address opens nothing: addresses end up in histories and logs.
    expect((await fetch(`${base}/auth?token=${token}`)).status).toBe(401)

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`)
    const reply = new Promise<{ id: number; result?: unknown; error?: string }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; result?: unknown }
      if (message.id === 1) resolve(message as { id: number })
    }))
    await new Promise(resolve => socket.once('open', resolve))
    socket.send(JSON.stringify({ id: 1, method: 'bots.list', args: [] }))
    expect(Array.isArray((await reply).result)).toBe(true)
    expect(remote.status().devices).toMatchObject([{ name: 'Test phone', online: true }])

    const denied = new Promise<{ id: number; error?: string }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id: number; error?: string }
      if (message.id === 2) resolve(message)
    }))
    socket.send(JSON.stringify({ id: 2, method: 'remote.pair', args: [] }))
    const response = await denied
    expect(response).toEqual({ id: 2, error: expect.stringContaining('only look') })
    const { entries } = await ctx.log.query({ eventPrefix: 'error.caught' })
    expect(entries).toContainEqual(expect.objectContaining({
      level: 'error', event: 'error.caught',
      data: expect.objectContaining({ code: 'remote.call', where: 'remote.ts remote.pair', message: response.error }),
    }))

    const closed = new Promise(resolve => socket.once('close', resolve))
    remote.revoke(remote.status().devices[0]?.id ?? '')
    await closed
    expect((await fetch(`${base}/auth`, bearer(token))).status).toBe(401)
  })

  const refused = async (address: string, headers?: Record<string, string>): Promise<number> => new Promise(resolve => {
    const socket = new WebSocket(address, headers === undefined ? {} : { headers })
    socket.on('unexpected-response', (request, response) => {
      request.destroy()
      resolve(response.statusCode ?? 0)
    })
    socket.on('open', () => {
      socket.close()
      resolve(101)
    })
    socket.on('error', () => undefined)
  })

  it('opens a connection with a ticket that works once, and never with the token in the address', async () => {
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const ws = `ws://127.0.0.1:${port}/ws`

    expect((await fetch(`${base}/ticket`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/ticket`, { ...bearer('wrong'), method: 'POST' })).status).toBe(401)
    expect(await refused(`${ws}?token=wrong`)).toBe(401)
    expect(await refused(`${ws}?ticket=made-up`)).toBe(401)
    expect(await refused(ws)).toBe(401)

    const ticket = await ticketFor(token)
    expect(ticket).not.toBe(token)
    expect(await refused(`${ws}?ticket=${ticket}`)).toBe(101)
    expect(await refused(`${ws}?ticket=${ticket}`)).toBe(401)
    // A program, which can send a header with its socket, needs no ticket.
    expect(await refused(ws, { authorization: `Bearer ${token}` })).toBe(101)
  })

  it('lets a ticket run out, and takes it back when the device is unpaired', async () => {
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const ws = `ws://127.0.0.1:${port}/ws`
    const now = Date.now
    try {
      const late = await ticketFor(token)
      Date.now = () => now() + TICKET_TTL_MS + 1
      expect(await refused(`${ws}?ticket=${late}`)).toBe(401)
    } finally {
      Date.now = now
    }
    const unused = await ticketFor(token)
    remote.revoke(remote.status().devices[0]?.id ?? '')
    expect(await refused(`${ws}?ticket=${unused}`)).toBe(401)
  })

  it('still lets in a linked computer on an older version, which names its token in the address', async () => {
    await remote.enable()
    const pairAs = async (body: Record<string, unknown>): Promise<string> => {
      const response = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: remote.pair().pairing?.code, ...body }) })
      return (await response.json() as { token: string }).token
    }
    const computer = legacyComputer(dataDir, 'Studio', 'node-studio').token
    const bypass = await fetch(base + '/pair', { method: 'POST', body: JSON.stringify({
      code: remote.pair().pairing?.code, name: 'Other computer', node: { id: 'another-node' },
    }) })
    expect(bypass.status).toBe(403)
    const phone = await pairAs({ name: 'Phone' })
    expect(await refused(`ws://127.0.0.1:${port}/ws?token=${computer}`)).toBe(101)

    // A page the phone loaded before this version still names its token: it is told to load the page again, and
    // is not served. Refusing it would make that page forget its token.
    const old = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${phone}`)
    const heard: Array<Record<string, unknown>> = []
    old.on('message', raw => heard.push(JSON.parse(String(raw)) as Record<string, unknown>))
    old.on('open', () => old.send(JSON.stringify({ id: 1, method: 'bots.list', args: [] })))
    await new Promise(resolve => old.once('close', resolve))
    expect(heard).toHaveLength(1)
    expect(heard[0]).toMatchObject({ reset: true })
    expect(remote.status().devices.find(device => device.name === 'Phone')?.online).toBe(false)
  })

  it('admits one owned computer for another once approved at this window, and refuses a guest and a phone', async () => {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
    const guest = legacyComputer(dataDir, 'Guest', 'guest-node')
    const owned = legacyComputer(dataDir, 'Laptop', 'laptop-node')
    const file = join(dataDir, 'devices.json')
    const saved = readJson(file, []) as Array<Record<string, unknown>>
    const guestDevice = saved.find(device => device['nodeId'] === 'guest-node')
    guestDevice!.permission = { agents: ['a'], projects: ['p'], may: ['see state'], completed: 0, givenAt: Date.now(), givenBy: 'Test', until: Date.now() + 60_000 }
    writeJson(file, saved)
    await remote.enable()
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const exported = publicKey.export({ format: 'jwk' }) as { kty: 'EC'; crv: 'P-256'; x: string; y: string }
    const key = { kty: exported.kty, crv: exported.crv, x: exported.x, y: exported.y }
    const ask = async (
      address: string,
      method = 'nodes.grantOwned',
      args: unknown[] = ['mini-node', 'Mini', key],
      as?: unknown,
    ): Promise<{ error?: string; result?: { deviceId?: string } | boolean }> => {
      const socket = new WebSocket(address)
      const reply = new Promise<{ error?: string; result?: { deviceId?: string } | boolean }>(resolve => socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; error?: string; result?: { deviceId?: string } | boolean }
        if (message.id === 1) resolve(message)
      }))
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      socket.send(JSON.stringify({ id: 1, method, args, as }))
      try { return await reply } finally { socket.close() }
    }
    const names = (): string[] => remote.status().devices.map(device => device.name)
    const before = names()
    expect((await ask(`ws://127.0.0.1:${port}/ws?token=${guest.token}`)).error).toBe(LINK_GUEST)
    expect(names()).toEqual(before)
    const phone = (await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }).token
    expect((await ask(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(phone)}`)).error).toBe(LINK_FROM_OWNED)
    expect(names().filter(name => name === 'Mini')).toEqual([])
    // Only one of the person's own computers may say an introduction was answered.
    expect((await ask(`ws://127.0.0.1:${port}/ws?token=${guest.token}`, 'nodes.ownedAnswered', ['mini-node'])).error).toBe(LINK_GUEST)
    expect((await ask(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(phone)}`, 'nodes.ownedAnswered', ['mini-node'])).error).toBe(LINK_FROM_OWNED)
    const heard: unknown[] = []
    ctx.on('link/joined', event => heard.push(event))
    const journal = vi.spyOn(ctx.log, 'write')
    const address = `ws://127.0.0.1:${port}/ws?token=${owned.token}`
    expect((await ask(address, 'nodes.ownedReady', [])).error).toBe(LINK_FROM_OWNED)
    expect((await ask(address, 'nodes.ownedPeers', [])).error).toBe(LINK_FROM_OWNED)
    expect((await ask(address, 'nodes.grantOwned', ['mini-node', 'Mini', key, { automatic: true }])).error).toBe(LINK_FROM_OWNED)
    expect((await ask(address, 'nodes.grantOwned', ['mini-node', 'Mini', key], { kind: 'person' })).error).toBe(LINK_FROM_OWNED)
    // The first time, the request waits with the invitations for this window, and the journal names who asked.
    const askedBy = { id: 'laptop-node', name: 'Laptop' }
    expect((await ask(address)).error).toContain(INTRODUCTION_WAITS)
    expect((await ask(address)).error).toContain(INTRODUCTION_WAITS)
    expect(names().filter(name => name === 'Mini')).toEqual([])
    const [request] = remote.linkRequests()
    expect(remote.linkRequests()).toHaveLength(1)
    expect(request).toMatchObject({ nodeId: 'mini-node', name: 'Mini', fingerprint: nodeFingerprint(key), permissionSource: 'introduction', introducedBy: askedBy })
    expect(journal).toHaveBeenCalledWith('info', 'link.requested', { data: { id: request!.id, fingerprint: nodeFingerprint(key), askedBy } })
    expect(remote.approveLink(request!.id, '')).toBe(true)
    expect(remote.linkRequests()).toEqual([])
    expect(heard).toEqual([])
    const granted = await ask(address)
    expect(granted.error).toBeUndefined()
    const added = remote.status().devices.find(device => device.name === 'Mini')
    expect(added?.computer).toBe(true)
    expect(added?.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0 })
    expect(added?.permission).not.toHaveProperty('until')
    expect(added?.permission).not.toHaveProperty('taskLimit')
    expect(added?.invitationId).toBeUndefined()
    // The join is said once Mini connects: until then the computer that asked may still take it back.
    expect(heard).toEqual([])
    expect(journal).toHaveBeenCalledWith('info', 'link.approved', { data: {
      id: request!.id, fingerprint: nodeFingerprint(key), approvedBy: added?.permission?.givenBy, askedBy,
    } })
    expect((await ask(address, 'nodes.dropOwned', ['mini-node', 'another-grant'])).result).toBe(false)
    expect((await ask(address, 'nodes.dropOwned', ['mini-node', added?.id])).result).toBe(true)
    // Mini may have kept the link anyway: its token is answered with the end notice, so it drops the link by itself.
    const dropped = await fetch(`${base}/ticket`, { ...bearer((granted.result as { token: string }).token), method: 'POST' })
    expect(dropped.status).toBe(401)
    expect(dropped.headers.get(LINK_ENDED)).toBeTruthy()
    // Taken back before it connected, the answer stands: the pair links again by itself, with no new request.
    expect((await ask(address)).error).toBeUndefined()
    expect(remote.linkRequests()).toEqual([])
    // Revoked by the person, it does not: letting it in again asks again.
    remote.revoke(remote.status().devices.find(device => device.name === 'Mini')!.id)
    expect((await ask(address)).error).toContain(INTRODUCTION_WAITS)
    expect(remote.linkRequests()).toHaveLength(1)
  })

  it('takes as approved, on the first start, only the own computers whose links are in effect and whose keys it kept', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'perkos-seed-'))
    const keyOf = () => {
      const { kty, crv, x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as { kty: 'EC'; crv: 'P-256'; x: string; y: string }
      return { kty, crv, x, y }
    }
    const own = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test' }
    const guest = { agents: ['a'], projects: ['p'], may: ['see state'], completed: 0, givenAt: 1, givenBy: 'Test' }
    const keys = Object.fromEntries(['owned', 'guest', 'ended', 'unconfirmed', 'introduced', 'outgoing', 'outgoingGuest', 'outgoingAccount'].map(name => [name, keyOf()]))
    const device = (name: string, extra: Record<string, unknown>) => ({ id: `device-${name}`, name, nodeId: `node-${name}`, tokenHash: name, pairedAt: 1, key: keys[name], permission: own, ...extra })
    writeJson(join(folder, 'devices.json'), [
      device('owned', { lastSeenAt: 2 }),
      device('guest', { permission: guest }),
      device('ended', { permission: { ...own, endedAt: 1 } }),
      device('unconfirmed', { account: { deviceId: 'account-device', checkedAt: 0 } }),
      device('introduced', { introduced: true }),
      { ...device('keyless', {}), key: undefined },
    ])
    writeJson(join(folder, 'nodes.json'), [
      { id: 'node-outgoing', name: 'Outgoing', key: keys['outgoing'], permission: own },
      { id: 'node-outgoingGuest', name: 'Guest', key: keys['outgoingGuest'], permission: guest },
      // Made by the account, with a guest's permission: the account alone does not make it one of the person's own.
      { id: 'node-outgoingAccount', name: 'Account', key: keys['outgoingAccount'], permission: guest, account: { deviceId: 'd', checkedAt: Date.now() } },
    ])
    const seeded = new RemoteAccess(ctx, { dataDir: folder, webRoot: join(folder, 'web'), port: await freePort() })
    try {
      const kept = readJson(join(folder, 'introductions.json'), {}) as Record<string, { nodeId: string; approved: boolean }>
      expect(Object.values(kept).map(entry => entry.nodeId).sort()).toEqual(['node-outgoing', 'node-owned'])
      expect(Object.keys(kept).sort()).toEqual([thumbprintOf(keys['outgoing']!), thumbprintOf(keys['owned']!)].sort())
    } finally {
      await seeded.dispose()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('asks the computer that introduces a ninth computer to wait, while eight wait here', async () => {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
    const permission = { agents: 'all' as const, projects: 'all' as const, may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test' }
    const introduce = (index: number) => {
      const { kty, crv, x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as { kty: 'EC'; crv: 'P-256'; x: string; y: string }
      return () => remote.introduction({ id: 'laptop-node', name: 'Laptop' }, { id: `node-${index}`, name: `Computer ${index}`, key: { kty, crv, x, y } }, permission)
    }
    for (let index = 0; index < 8; index += 1) expect(introduce(index)).toThrow(IntroductionWaits)
    expect(remote.linkRequests()).toHaveLength(8)
    // A full queue is a wait too, with the same words, so the computer that asked backs off and tries again later.
    const full = introduce(8)
    expect(full).toThrow(IntroductionWaits)
    expect(full).toThrow(INTRODUCTION_WAITS)
    expect(full).toThrow('too many link requests')
    expect(remote.linkRequests()).toHaveLength(8)
  })

  it('lets a computer introduced by another one in on the encrypted port only, from its first connection', async () => {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
    const owned = legacyComputer(dataDir, 'Laptop', 'laptop-node')
    await remote.enable()
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const { kty, crv, x, y } = publicKey.export({ format: 'jwk' }) as { kty: 'EC'; crv: 'P-256'; x: string; y: string }
    const key = { kty, crv, x, y }
    // As an older computer asks: no automatic option, so nothing in the request says to use the encrypted port.
    const grant = async (): Promise<{ error?: string; result?: { token?: string; tlsPort?: number } }> => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${owned.token}`)
      const reply = new Promise<{ error?: string; result?: { token?: string; tlsPort?: number } }>(resolve => socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; error?: string; result?: { token?: string; tlsPort?: number } }
        if (message.id === 1) resolve(message)
      }))
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      socket.send(JSON.stringify({ id: 1, method: 'nodes.grantOwned', args: ['mini-node', 'Mini', key] }))
      try { return await reply } finally { socket.close() }
    }
    expect((await grant()).error).toContain(INTRODUCTION_WAITS)
    expect(remote.approveLink(remote.linkRequests()[0]!.id, '')).toBe(true)
    const granted = await grant()
    expect(granted.result?.tlsPort).toBe((tlsServer().address() as { port: number }).port)
    const token = granted.result!.token!
    const saved = (readJson(join(dataDir, 'devices.json'), []) as Array<{ nodeId?: string; tlsRequired?: true }>).find(device => device.nodeId === 'mini-node')
    expect(saved?.tlsRequired).toBe(true)
    // Never over plain HTTP: not a ticket, nor a socket that names its token.
    const ticket = await fetch(`${base}/ticket`, { ...bearer(token), method: 'POST' })
    expect(ticket.status).toBe(403)
    expect(await ticket.json()).toMatchObject({ error: 'Use the encrypted link port.' })
    expect(await refused(`ws://127.0.0.1:${port}/ws?token=${token}`)).not.toBe(101)
  })

  it('refuses a router request from a linked computer not let in by the same account, and from a phone', async () => {
    await remote.enable()
    const computer = legacyComputer(dataDir, 'Studio', 'node-studio').token
    const phone = (await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }).token
    const ask = async (address: string): Promise<{ error?: string }> => {
      const socket = new WebSocket(address)
      const reply = new Promise<{ error?: string }>(resolve => socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; error?: string }
        if (message.id === 1) resolve(message)
      }))
      await new Promise(resolve => socket.once('open', resolve))
      socket.send(JSON.stringify({ id: 1, method: 'projects.takeRouter', args: ['project'] }))
      const answer = await reply
      socket.close()
      return answer
    }
    expect((await ask(`ws://127.0.0.1:${port}/ws?token=${computer}`)).error).toContain('same person')
    expect((await ask(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(phone)}`)).error).toContain('only look')
  })

  it('stops letting codes through after five wrong ones', async () => {
    await remote.enable()
    const code = remote.pair().pairing?.code ?? ''
    const wrong = code === '999999' ? '888888' : '999999'
    for (let i = 0; i < 5; i++) await pairWith(wrong)
    expect((await pairWith(code)).status).toBe(410)
  })

  it('limits disk writes while publishing turn events to a connected device with a full replay ring', async () => {
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const turn = { type: 'turn/text', botId: 'b', chatId: 'c', turnId: 't', delta: 'x' } as const
    for (let i = 0; i < 4000; i++) ctx.emit('turn/event', turn)
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}`)
    try {
      await new Promise(resolve => socket.once('message', resolve))
      vi.mocked(writeJson).mockClear()
      for (let i = 0; i < 2000; i++) ctx.emit('turn/event', turn)
      const writes = (file: string): number => vi.mocked(writeJson).mock.calls.filter(([path]) => path === join(dataDir, file)).length
      expect(writes('remote-sequence.json')).toBeLessThanOrEqual(3)
      expect(writes('remote-events.json')).toBe(0)
    } finally {
      socket.close()
    }
  })

  it('replays missed milestones across a server restart and resets an expired position', async () => {
    await remote.enable()
    const code = remote.pair().pairing?.code ?? ''
    const { token } = await (await pairWith(code)).json() as { token: string }
    const open = async (since?: number, boot?: string): Promise<{ socket: WebSocket; messages: Array<Record<string, unknown>> }> => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}${since === undefined ? '' : `&since=${since}`}${boot === undefined ? '' : `&boot=${boot}`}`)
      const messages: Array<Record<string, unknown>> = []
      socket.on('message', raw => messages.push(JSON.parse(String(raw)) as Record<string, unknown>))
      await new Promise(resolve => socket.once('open', resolve))
      return { socket, messages }
    }
    const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))

    const first = await open()
    await settle()
    const { seq: start, boot, run } = first.messages[0]?.['hello'] as { seq: number; boot: string; run: string }
    first.socket.close()
    await settle()
    ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'free', model: '', instructions: '' })
    ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'free', model: '', instructions: '' })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', milestone: 'finished', at: 1 })

    const fromZero = await open(0, boot)
    await settle()
    expect(fromZero.messages.some(message => message['reset'] === true)).toBe(false)
    expect(fromZero.messages.some(message => (message['event'] as { type?: string } | undefined)?.type === 'task/milestone')).toBe(true)
    const lastBots = fromZero.messages.map(message => message['event'] as { type: string; bots?: Array<{ name: string }> }).filter(event => event?.type === 'bots').at(-1)
    expect(lastBots?.bots?.map(bot => bot.name)).toContain('Builder')
    const turn = { type: 'turn/text', botId: 'b', chatId: 'c', turnId: 't', delta: 'x' } as const
    ctx.emit('turn/event', turn)
    await settle()
    const turnPosition = fromZero.messages.at(-1)
    expect(turnPosition).toMatchObject({ seq: expect.any(Number), event: turn })
    const afterTurn = turnPosition?.['seq'] as number
    const { seq: ceiling } = JSON.parse(readFileSync(join(dataDir, 'remote-sequence.json'), 'utf8')) as { seq: number }
    expect(ceiling).toBeGreaterThan(afterTurn)
    fromZero.socket.close()
    await remote.dispose()
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await remote.start()
    const fromTurn = await open(afterTurn, boot)
    await settle()
    expect(fromTurn.messages.some(message => message['reset'] === true)).toBe(false)
    const turnHello = fromTurn.messages.find(message => 'hello' in message)?.['hello'] as { seq: number; boot: string }
    expect(turnHello.boot).toBe(boot)
    expect(turnHello.seq).toBeGreaterThanOrEqual(ceiling)
    fromTurn.socket.close()
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', milestone: 'needs-you', at: 2 })
    const replayFromTurn = await open(afterTurn, boot)
    await settle()
    expect(replayFromTurn.messages.some(message => message['reset'] === true)).toBe(false)
    expect(replayFromTurn.messages.find(message => (message['event'] as { type?: string } | undefined)?.type === 'task/milestone'))
      .toMatchObject({ event: { milestone: 'needs-you' } })
    replayFromTurn.socket.close()

    const back = await open(start, boot)
    await settle()
    const missed = back.messages.filter(message => typeof message['seq'] === 'number')
    expect(missed.length).toBeGreaterThanOrEqual(2)
    expect(back.messages.some(message => message['reset'] === true)).toBe(false)
    const resumed = back.messages.find(message => 'hello' in message)?.['hello'] as { boot: string; run: string }
    expect(resumed).toMatchObject({ boot, run: expect.any(String) })
    expect(resumed.run).not.toBe(run)
    expect(missed.map(message => message['event']).filter(event => (event as { type: string }).type === 'task/milestone')).toEqual([
      { type: 'task/milestone', projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', milestone: 'finished', at: 1 },
      { type: 'task/milestone', projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', milestone: 'needs-you', at: 2 },
    ])
    back.socket.close()
    await settle()

    await remote.dispose()
    const small = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port, recentEvents: 1 })
    remote = small
    await small.enable()
    for (const name of ['A', 'B', 'C']) ctx.bots.create({ name, role: 'builder', runtime: 'free', model: '', instructions: '' })
    const restarted = await open(1, boot)
    await settle()
    expect(restarted.messages[0]).toMatchObject({ reset: true, boot })
    restarted.socket.close()
    const late = await open(1, 'unknown-history')
    await settle()
    expect(late.messages[0]).toMatchObject({ reset: true })
    late.socket.close()
  })

  it('never sends a paired device what a terminal prints, live or when it catches up', async () => {
    await remote.enable()
    const code = remote.pair().pairing?.code ?? ''
    const { token } = await (await pairWith(code)).json() as { token: string }
    const open = async (since?: number, boot?: string): Promise<{ socket: WebSocket; messages: Array<Record<string, unknown>> }> => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}${since === undefined ? '' : `&since=${since}`}${boot === undefined ? '' : `&boot=${boot}`}`)
      const messages: Array<Record<string, unknown>> = []
      socket.on('message', raw => messages.push(JSON.parse(String(raw)) as Record<string, unknown>))
      await new Promise(resolve => socket.once('open', resolve))
      return { socket, messages }
    }
    const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))
    const types = (messages: Array<Record<string, unknown>>): string[] => messages.filter(message => typeof message['seq'] === 'number').map(message => (message['event'] as { type: string }).type)

    const first = await open()
    await settle()
    const { seq: start, boot } = first.messages[0]?.['hello'] as { seq: number; boot: string }
    // The person's own shell prints at the computer; then something every device hears of.
    ctx.emit('terminal/data', 't1', 'export EXAMPLE_KEY=only-at-the-computer')
    ctx.emit('terminal/exit', 't1', 0)
    ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'free', model: '', instructions: '' })
    await settle()
    expect(types(first.messages)).toContain('bots')
    expect(types(first.messages).filter(type => type.startsWith('terminal/'))).toEqual([])
    expect(JSON.stringify(first.messages)).not.toContain('only-at-the-computer')
    // The numbers a device counts by have no gap where the terminal spoke.
    expect(first.messages.map(message => message['seq']).find(seq => typeof seq === 'number')).toBe(start + 1)
    first.socket.close()
    await settle()

    // Nor is it kept for a device that connects again and asks for what it missed.
    const back = await open(start, boot)
    await settle()
    expect(types(back.messages)).toContain('bots')
    expect(types(back.messages).filter(type => type.startsWith('terminal/'))).toEqual([])
    expect(JSON.stringify(back.messages)).not.toContain('only-at-the-computer')
    back.socket.close()
  })

  it('never tells a paired device the code that pairs the next one, live or when it catches up', async () => {
    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const open = async (since?: number, boot?: string): Promise<{ socket: WebSocket; messages: Array<Record<string, unknown>> }> => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}${since === undefined ? '' : `&since=${since}`}${boot === undefined ? '' : `&boot=${boot}`}`)
      const messages: Array<Record<string, unknown>> = []
      socket.on('message', raw => messages.push(JSON.parse(String(raw)) as Record<string, unknown>))
      await new Promise(resolve => socket.once('open', resolve))
      return { socket, messages }
    }
    const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))
    const remotes = (messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> => messages.flatMap(message => { const event = message['event'] as { type?: string; remote?: Record<string, unknown> } | undefined; return event?.type === 'remote' && event.remote !== undefined ? [event.remote] : [] })

    const first = await open()
    await settle()
    const { seq: start, boot } = first.messages[0]?.['hello'] as { seq: number; boot: string }
    // The person opens a code at the computer, for another device.
    const code = remote.pair().pairing?.code ?? ''
    expect(code).toMatch(/^\d{6}$/)
    await settle()
    // The device hears that something changed, and who is paired; the code is the computer's alone.
    expect(remotes(first.messages).length).toBeGreaterThanOrEqual(1)
    for (const status of remotes(first.messages)) expect(status).not.toHaveProperty('pairing')
    expect(JSON.stringify(first.messages)).not.toContain(code)
    expect(remotes(first.messages).at(-1)?.['devices']).toHaveLength(1)
    // The window still has it: it is the only place the code is read.
    expect(remote.status().pairing?.code).toBe(code)
    first.socket.close()
    await settle()

    const back = await open(start, boot)
    await settle()
    for (const status of remotes(back.messages)) expect(status).not.toHaveProperty('pairing')
    expect(JSON.stringify(back.messages)).not.toContain(code)
    back.socket.close()
  })

  // Seeding the large persisted board can exceed the default timeout under concurrent checks.
  it('batches task fields per project and gives older clients and reconnects full boards', { timeout: 30_000 }, async () => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Active' })
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other' })
    const tasks = Array.from({ length: 85 }, (_, index) => ctx.projects.createTask({
      projectId: project.id, name: `Task ${index}`, prompt: 'x'.repeat(9500),
    }))
    const [task, removed] = tasks
    const quiet = ctx.projects.createTask({ projectId: other.id, name: 'Unchanged' })
    await vi.waitFor(() => expect(ctx.projects.publishedBoard(project.id).tasks).toHaveLength(85))

    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const open = async (version = '', cursor = '') => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}${version}${cursor}`)
      const boards: Array<{ event: BoardDelta | BoardSnapshot; bytes: number }> = []
      let hello: { seq: number; boot: string } | undefined
      socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { hello?: typeof hello; event?: BoardDelta | BoardSnapshot }
        if (message.hello !== undefined) hello = message.hello
        if ((message.event?.type === 'tasks' || message.event?.type === 'tasks/delta') && message.event.projectId === project.id) {
          boards.push({ event: message.event, bytes: Buffer.byteLength(String(raw)) })
        }
      })
      await new Promise(resolve => socket.once('open', resolve))
      return { socket, boards, hello: () => hello }
    }
    const version = `&boardVersion=${BOARD_VERSION}`
    const modern = await open(version)
    const legacy = await open()
    await vi.waitFor(() => {
      expect(modern.boards).toHaveLength(1)
      expect(legacy.boards).toHaveLength(1)
    })
    const initial = modern.boards[0]!.event as BoardSnapshot
    const { seq, boot } = modern.hello()!
    expect(initial.tasks).toHaveLength(85)
    expect(legacy.boards[0]!.event).toEqual(initial)
    const requested = new Promise(resolve => {
      modern.socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; result?: BoardSnapshot }
        if (message.id === 1) resolve(message.result)
      })
    })
    modern.socket.send(JSON.stringify({ id: 1, method: 'tasks.snapshot', args: [project.id] }))
    expect(await requested).toEqual(initial)

    ctx.projects.record(task!.id, { status: 'In progress' })
    ctx.projects.record(task!.id, { dispatchState: 'working' })
    ctx.projects.record(task!.id, { dispatchState: null })
    ctx.projects.updateTask(quiet.id, { priority: 'High' })
    await vi.waitFor(() => {
      expect(modern.boards).toHaveLength(2)
      expect(legacy.boards).toHaveLength(2)
    })
    const start = modern.boards[1]!
    expect(start.event).toMatchObject({ type: 'tasks/delta', added: [], removed: [], changed: [{ id: task!.id, fields: { status: 'In progress' } }] })
    expect(start.bytes).toBeLessThan(10_000)
    const updated = applyBoardEvent(initial, start.event)
    expect(updated).toEqual(legacy.boards[1]!.event)

    ctx.projects.removeTask(removed!.id)
    await vi.waitFor(() => expect(modern.boards).toHaveLength(3))
    expect(modern.boards[2]!.event).toMatchObject({ type: 'tasks/delta', removed: [removed!.id] })
    const back = await open(version, `&since=${seq}&boot=${boot}`)
    await vi.waitFor(() => expect(back.boards).toHaveLength(1))
    expect(back.boards[0]!.event).toEqual(applyBoardEvent(updated, modern.boards[2]!.event))
    for (const { socket } of [modern, legacy, back]) socket.close()
  })

  it('delivers a renderable linked board update to a versioned device and only the change to the local window', async () => {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Linked project' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Before' })
    const initial: BoardSnapshot = {
      type: 'tasks', projectId: project.id, version: BOARD_VERSION, revision: 1, tasks: [task],
    }
    const delta: BoardDelta = {
      type: 'tasks/delta', projectId: project.id, version: BOARD_VERSION, revision: 2,
      added: [], removed: [], changed: [{ id: task.id, fields: { name: 'After' }, unset: [] }],
    }
    const updated = applyBoardEvent(initial, delta)!
    const nodeId = 'linked'
    const envelope = (event: BoardSnapshot) => ({ type: 'node/event', nodeId, event })

    await remote.enable()
    const { token } = await (await pairWith(remote.pair().pairing?.code ?? '')).json() as { token: string }
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}&boardVersion=${BOARD_VERSION}`)
    const device: CoreEvent[] = []
    socket.on('message', raw => {
      const { event } = JSON.parse(String(raw)) as { event?: CoreEvent }
      if (event?.type === 'node/event' && event.nodeId === nodeId) device.push(event)
    })
    const window: CoreEvent[] = []
    const stop = forwardEvents(ctx, event => {
      if (event.type === 'node/event' && event.nodeId === nodeId) window.push(event)
    })
    try {
      await new Promise(resolve => socket.once('open', resolve))
      ctx.emit('nodes/event', nodeId, initial)
      await vi.waitFor(() => expect(device).toEqual([envelope(initial)]))
      ctx.emit('nodes/event', nodeId, delta, updated)
      await vi.waitFor(() => expect(device).toHaveLength(2))
      expect.soft(device[1]).toEqual(envelope(updated))
      // The window never gets another computer's whole board again on a change: it reads none from this envelope.
      expect.soft(window).toEqual([envelope(initial), { type: 'node/event', nodeId, event: delta }])
    } finally {
      stop()
      socket.close()
    }
  })

  it('keeps one snapshot of each thing for a device catching up, and every part of what only adds', async () => {
    expect(snapshotKey({ type: 'tasks', projectId: 'p', tasks: [] })).toBe('tasks:p')
    expect(snapshotKey({ type: 'node/event', nodeId: 'n', event: { type: 'tasks', projectId: 'p', tasks: [] } })).toBe('node:n:tasks:p')
    expect(snapshotKey({ type: 'node/event', nodeId: 'n', event: { type: 'turn/text', botId: 'b', chatId: 'c', turnId: 't', delta: 'x' } })).toBeUndefined()
    expect(snapshotKey({ type: 'turn/text', botId: 'b', chatId: 'c', turnId: 't', delta: 'x' })).toBeUndefined()

    await remote.enable()
    const code = remote.pair().pairing?.code ?? ''
    const { token } = await (await pairWith(code)).json() as { token: string }
    const open = async (since?: number, boot?: string): Promise<{ socket: WebSocket; messages: Array<Record<string, unknown>> }> => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${await ticketFor(token)}${since === undefined ? '' : `&since=${since}`}${boot === undefined ? '' : `&boot=${boot}`}`)
      const messages: Array<Record<string, unknown>> = []
      socket.on('message', raw => messages.push(JSON.parse(String(raw)) as Record<string, unknown>))
      await new Promise(resolve => socket.once('open', resolve))
      return { socket, messages }
    }
    const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))
    const first = await open()
    await settle()
    const { seq: start, boot } = first.messages[0]?.['hello'] as { seq: number; boot: string }
    first.socket.close()
    await settle()
    for (const name of ['One', 'Two', 'Three', 'Four']) ctx.bots.create({ name, role: 'builder', runtime: 'free', model: '', instructions: '' })
    const back = await open(start, boot)
    await settle()
    const bots = back.messages.map(message => message['event'] as { type: string; bots?: Array<{ name: string }> } | undefined).filter(event => event?.type === 'bots')
    // Four changes, one snapshot kept: the latest, with everything in it.
    expect(bots).toHaveLength(1)
    expect(bots[0]?.bots?.map(bot => bot.name)).toEqual(expect.arrayContaining(['One', 'Two', 'Three', 'Four']))
    expect(back.messages.some(message => message['reset'] === true)).toBe(false)
    expect(back.messages.every(message => message['key'] === undefined)).toBe(true)
    back.socket.close()
  })
})

describe('live turns', () => {
  it('keeps each running turn as far as it got, and drops it when it ends', async () => {
    const { LiveTurns } = await import('../src/main/core/live')
    const live = new Context()
    await live.plugin(LiveTurns)
    const base = { botId: 'b1', chatId: 'c1', turnId: 't1' }
    live.emit('turn/event', { type: 'turn/start', ...base, source: 'Free models' })
    live.emit('turn/event', { type: 'turn/text', ...base, delta: 'Hello ' })
    live.emit('turn/event', { type: 'turn/text', ...base, delta: 'there' })
    live.emit('turn/event', { type: 'turn/tool', ...base, tool: { id: 'x', name: 'bash', title: '$ ls', state: 'running' } })
    live.emit('turn/event', { type: 'turn/tool', ...base, tool: { id: 'x', name: 'bash', title: '$ ls', state: 'done', output: 'a' } })
    live.emit('turn/event', { type: 'turn/approval', ...base, approval: { id: 'q', tool: 'bash', reason: 'outside', state: 'asking' } })
    expect(live.live.list()).toEqual([{ ...base, source: 'Free models', text: 'Hello there', tools: [{ id: 'x', name: 'bash', title: '$ ls', state: 'done', output: 'a' }], approvals: [{ id: 'q', tool: 'bash', reason: 'outside', state: 'asking' }] }])
    live.emit('turn/event', { type: 'turn/done', ...base, message: { role: 'assistant', content: 'Hello there', at: 1 } })
    expect(live.live.list()).toEqual([])
    await live.fiber.dispose()
  })
})
