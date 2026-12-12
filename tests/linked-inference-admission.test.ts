import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { LocalInference } from '../src/main/local-inference'
import { RemoteAccess } from '../src/main/remote'
import { LOCAL_INFERENCE_RESERVATION as limits } from '../src/shared/contract'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { LINKED_INFERENCE_CANCEL, LINKED_INFERENCE_MODELS, LINKED_INFERENCE_PULL, LINKED_INFERENCE_RELEASE, LINKED_INFERENCE_REQUEST, LINKED_INFERENCE_START,
  type LinkedInferenceBinding, type LinkedInferenceOffer, type LinkedInferencePeer } from '../src/shared/linked-inference'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { sharedData } from './shared-data'

// This fixture exercises the real authenticated transport. The Desktop's
// local workflow guard is a separate boundary and supplies this exact tuple.
const model = 'fixture-local-model'
const contextWindow = 32768
let backend: Server | undefined
let inference: LocalInference | undefined
const machines: Array<{ ctx: Context; dir: string; remote?: RemoteAccess }> = []

afterEach(async () => {
  vi.useRealTimers()
  inference?.stop()
  backend?.close()
  backend?.closeAllConnections()
  for (const { ctx, dir, remote } of machines.splice(0)) {
    await remote?.dispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

async function computer() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-inference-link-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  return { ctx, dir }
}

async function fixture(replyToChat?: (req: IncomingMessage, res: ServerResponse) => void) {
  const [provider, holder, other] = await Promise.all([computer(), computer(), computer()])
  const remote = new RemoteAccess(provider.ctx, { dataDir: provider.dir, webRoot: join(provider.dir, 'web'), port: await freePort() })
  machines.find(machine => machine.ctx === provider.ctx)!.remote = remote
  await remote.enable()
  const connect = async (machine: typeof holder) => {
    const node = await linkComputers(machine.ctx.nodes, remote)
    await expect.poll(() => machine.ctx.nodes.list().find(each => each.id === node.id), { timeout: 6000 })
      .toMatchObject({ encrypted: true, state: 'online' })
    return (method: string, args: unknown[], asking = AT_THE_WINDOW) => machine.ctx.nodes.call(node.id, method, args, asking)
  }
  // The provider can issue only one pairing invitation at a time.
  const use = await connect(holder)
  const wrongPeer = await connect(other)
  const slotChecks = vi.fn()
  const chat = vi.fn()
  backend = createServer((req, res) => {
    if (req.url === '/slots?fail_on_no_slot=1' && req.method === 'GET') {
      slotChecks()
      res.writeHead(200).end()
    } else if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      chat(req.headers.authorization)
      if (replyToChat) replyToChat(req, res)
      else {
        req.resume()
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'Ready' } }] }))
      }
    } else {
      res.writeHead(404).end()
    }
  }).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  const address = backend.address()
  if (address === null || typeof address === 'string') throw new Error('The test model did not listen.')
  const slot = new AbortController()
  const route = async () => ({
    id: 'fixture', label: 'Local test model', model, contextWindow, maxTokens: 8192, routeClass: 'local' as const,
    baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture-native-key',
    reserveSlot: () => ({ signal: slot.signal, apiKey: 'fixture-slot-key', release: () => slot.abort() }),
  })
  const local = inference = new LocalInference(async () => ({ model, route, reservationRoute: route }))
  await local.start()
  const consent = vi.fn(async (_holder: LinkedInferencePeer, _binding: LinkedInferenceBinding, _offer: LinkedInferenceOffer,
    _signal: AbortSignal): Promise<boolean | number> => true)
  remote.configureLinkedInference(local, consent)
  const binding = { projectId: randomUUID(), seatId: 'builder', agentId: randomUUID(), revision: 'a'.repeat(64) }
  const linkedDevice = () => {
    const fingerprint = holder.ctx.nodes.self().fingerprint
    const device = remote.status().devices.find(device => fingerprint !== undefined && device.fingerprint === fingerprint)
    if (device === undefined) throw new Error('The provider did not record the linked holder.')
    return device.id
  }
  return { local, slot, consent, slotChecks, chat, binding, holderId: holder.ctx.nodes.self().id, use, wrongPeer,
    holderNodes: holder.ctx.nodes, providerId: provider.ctx.nodes.self().id,
    endLink: () => remote.endLinkPermission(linkedDevice()),
    changeShare: () => remote.setLinkPermission(linkedDevice(), { projects: [], agents: [], may: ['see state'] }),
    disconnect: () => remote.stop() }
}

interface GrantedReservation { id: string; model: string; expiresAt: number; requestsLeft: number }

it('establishes two pinned links to the provider and keeps its reserved model metadata behind its local credential', async () => {
  const { use, wrongPeer, local, slotChecks, chat } = await fixture()
  await expect(use('runtimes.list', [], BY_ITSELF)).resolves.toEqual(expect.any(Array))
  await expect(wrongPeer('runtimes.list', [], BY_ITSELF)).resolves.toEqual(expect.any(Array))
  const lease = await local.reserve()
  const response = await fetch(lease.origin + '/v1/models', { headers: { authorization: `Bearer ${lease.key}` } })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: [{ id: model, perkos_reservation: { contextWindow } }] })
  expect(slotChecks).toHaveBeenCalledOnce()
  expect(chat).not.toHaveBeenCalled()
})

it('uses typed live calls to request, inspect and release the reservation over the pinned link', async () => {
  const { binding, holderNodes, providerId, slot, consent, chat, local } = await fixture()
  const connection = (await local.status())!
  const auth = { Authorization: 'Bearer ' + connection.key, 'Content-Type': 'application/json' }
  const localChat = () => fetch(connection.origin + '/v1/chat/completions', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Ready?' }], max_tokens: 10 }),
  })
  const identity = holderNodes.linkedInferenceIdentity(providerId)!
  expect(identity).toMatch(/^[a-zA-Z0-9_-]{43}$/)
  await expect(holderNodes.requestLinkedInference(providerId, binding, 'replaced-key')).rejects.toThrow()
  expect(consent).not.toHaveBeenCalled()
  const granted = await holderNodes.requestLinkedInference(providerId, binding, identity)
  await expect(holderNodes.linkedInferenceActive(providerId, granted.id, binding, identity)).resolves.toBe(true)
  expect(granted).toEqual({ id: expect.any(String), model, expiresAt: expect.any(Number), requestsLeft: limits.requests })
  expect(consent).toHaveBeenCalledOnce()
  await expect(holderNodes.linkedInferenceModels(providerId, granted.id, binding)).resolves.toEqual({
    model, contextWindow, maxBodyBytes: limits.maxBodyBytes, maxOutputTokens: limits.maxOutputTokens, requestsLeft: limits.requests,
  })
  const ordinaryModels = await fetch(connection.origin + '/v1/models', { headers: auth })
  expect(ordinaryModels.status).toBe(200)
  expect((await ordinaryModels.json()).data[0]).not.toHaveProperty('perkos_reservation')
  expect((await localChat()).status).toBe(429)
  expect(chat).not.toHaveBeenCalled()

  await expect(holderNodes.releaseLinkedInference(providerId, granted.id, binding)).resolves.toBe(true)
  expect(slot.signal.aborted).toBe(true)
  await expect(holderNodes.releaseLinkedInference(providerId, granted.id, binding)).resolves.toBe(true)
  await expect(holderNodes.linkedInferenceActive(providerId, granted.id, binding, identity)).resolves.toBe(false)
  const result = await localChat()
  expect(result.status).toBe(200)
  expect((await result.json()).choices[0].message.content).toBe('Ready')
  expect(chat).toHaveBeenCalledExactlyOnceWith('Bearer fixture-native-key')
}, 15_000)

it.each(['local revoke', 'expiry', 'link ended', 'link restricted', 'provider disconnected'] as const)('admits one linked Desktop seat and ends it on %s', async how => {
  const { local, slot, binding, holderId, consent, slotChecks, chat, use, wrongPeer, endLink, changeShare, disconnect } = await fixture()
  await expect(use(LINKED_INFERENCE_REQUEST, [binding], BY_ITSELF)).rejects.toThrow()
  expect(consent).not.toHaveBeenCalled()
  expect(slotChecks).not.toHaveBeenCalled()
  const granted = await use(LINKED_INFERENCE_REQUEST, [binding]) as GrantedReservation
  expect(granted).toEqual({ id: expect.any(String), model, expiresAt: expect.any(Number), requestsLeft: limits.requests })
  expect(consent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: holderId, fingerprint: expect.any(String) }),
    binding, { model, expiresAt: granted.expiresAt, requestsLeft: limits.requests,
      maxBodyBytes: limits.maxBodyBytes, maxOutputTokens: limits.maxOutputTokens }, expect.any(AbortSignal))
  expect(slotChecks).toHaveBeenCalledOnce()
  await expect(use(LINKED_INFERENCE_MODELS, [granted.id, binding], BY_ITSELF)).resolves.toEqual({ model, contextWindow,
    maxBodyBytes: limits.maxBodyBytes, maxOutputTokens: limits.maxOutputTokens, requestsLeft: limits.requests })
  for (const mismatch of [{ projectId: randomUUID() }, { seatId: 'reviewer' }, { agentId: randomUUID() }, { revision: 'b'.repeat(64) }]) {
    await expect(use(LINKED_INFERENCE_MODELS, [granted.id, { ...binding, ...mismatch }], BY_ITSELF)).rejects.toThrow()
  }
  await expect(wrongPeer(LINKED_INFERENCE_MODELS, [granted.id, binding], BY_ITSELF)).rejects.toThrow()
  await expect(wrongPeer(LINKED_INFERENCE_RELEASE, [granted.id, binding], BY_ITSELF)).resolves.toBe(false)
  await expect(use(LINKED_INFERENCE_RELEASE, [granted.id, { ...binding, seatId: 'other' }], BY_ITSELF)).resolves.toBe(false)
  expect(local.reservation()?.requestsLeft).toBe(limits.requests)
  expect(chat).not.toHaveBeenCalled()

  if (how === 'local revoke') {
    expect(local.revokeReservation(granted.id)).toBe(true)
  } else if (how === 'link ended') {
    endLink()
    expect(slot.signal.aborted).toBe(true)
  } else if (how === 'link restricted') {
    changeShare()
    expect(slot.signal.aborted).toBe(true)
  } else if (how === 'provider disconnected') {
    await disconnect()
    expect(slot.signal.aborted).toBe(true)
  } else {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(granted.expiresAt + 1)
  }
  await expect(use(LINKED_INFERENCE_MODELS, [granted.id, binding], BY_ITSELF)).rejects.toThrow()
  expect(local.reservation()).toBeNull()
  expect(slot.signal.aborted).toBe(true)
  expect(chat).not.toHaveBeenCalled()
}, 15_000)

it.each(['revoked link', 'restarted API'] as const)('refuses consent approved after a %s', async stale => {
  const { binding, consent, endLink, local, slotChecks, use } = await fixture()
  let approve!: (accepted: boolean) => void
  let asked!: () => void
  const prompted = new Promise<void>(resolve => { asked = resolve })
  let consentSignal: AbortSignal | undefined
  consent.mockImplementationOnce(async (_peer, _binding, _offer, signal) => {
    consentSignal = signal
    asked()
    return new Promise(resolve => { approve = resolve })
  })
  const outcome = use(LINKED_INFERENCE_REQUEST, [binding]).then(value => ({ value }), error => ({ error }))
  await Promise.race([prompted, outcome.then(result => { throw 'error' in result ? result.error : new Error('The call skipped consent.') })])
  if (stale === 'revoked link') endLink()
  else {
    local.stop()
    await local.start()
  }
  expect(consentSignal?.aborted).toBe(true)
  approve(true)
  expect(await outcome).toHaveProperty('error')
  expect(local.reservation()).toBeNull()
  expect(slotChecks).not.toHaveBeenCalled()
}, 15_000)

const chatInput = JSON.stringify({
  model, messages: [{ role: 'user', content: 'Synthetic Desk report' }], max_tokens: 16, stream: true,
})
const streamStart = 'data: {"choices":[{"delta":{"content":"Listo ✅"}}]}\n\n'
const streamEnd = 'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\ndata: [DONE]\n\n'

it('streams the exact approved Desk model over TLS without forwarding an engine credential', async () => {
  const { binding, holderNodes, providerId, chat, local, wrongPeer, use } = await fixture((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(streamStart + streamEnd)
  })
  const grant = await holderNodes.requestLinkedInference(providerId, binding)
  const foreign = { ...binding, agentId: randomUUID() }
  await expect(wrongPeer(LINKED_INFERENCE_START, [grant.id, binding, randomUUID(), chatInput], BY_ITSELF)).rejects.toThrow()
  await expect(use(LINKED_INFERENCE_START, [grant.id, foreign, randomUUID(), chatInput], BY_ITSELF)).rejects.toThrow()
  await expect(use(LINKED_INFERENCE_START, [grant.id, binding, randomUUID(), 'x'.repeat(limits.maxBodyBytes + 1)], BY_ITSELF)).rejects.toThrow()
  expect(chat).not.toHaveBeenCalled()

  const result = await holderNodes.linkedInferenceChat(providerId, grant.id, binding, chatInput, new AbortController().signal)
  expect(result.status).toBe(200)
  expect([...result.headers]).toEqual([['content-type', 'text/event-stream']])
  expect(await result.text()).toBe(streamStart + streamEnd)
  expect(chat).toHaveBeenCalledExactlyOnceWith('Bearer fixture-slot-key')
  await expect.poll(() => local.reservationUsage()).toMatchObject({ admitted: 1, completed: 1, upstreamRequests: 1,
    tokenUsage: { counted: 1, input: 12, output: 2 } })
  await expect(holderNodes.releaseLinkedInference(providerId, grant.id, binding)).resolves.toBe(true)
}, 15_000)

it('enforces the provider-selected request budget for its one authenticated client', async () => {
  const { binding, holderNodes, providerId, consent, local, slot, chat, wrongPeer } = await fixture()
  consent.mockResolvedValueOnce(limits.requests + 1).mockResolvedValueOnce(1)
  await expect(holderNodes.requestLinkedInference(providerId, binding)).rejects.toThrow()
  expect(local.reservation()).toBeNull()
  expect(slot.signal.aborted).toBe(false)
  const grant = await holderNodes.requestLinkedInference(providerId, binding)
  const [peer] = consent.mock.lastCall!
  expect(grant).toEqual({ id: expect.any(String), model, expiresAt: expect.any(Number), requestsLeft: 1 })
  expect(local.reservation()).toMatchObject({ ...grant, linkedClient: { name: peer.name, fingerprint: peer.fingerprint, requestLimit: 1 } })
  await expect(wrongPeer(LINKED_INFERENCE_START, [grant.id, binding, randomUUID(), chatInput], BY_ITSELF)).rejects.toThrow()
  expect(chat).not.toHaveBeenCalled()
  const turn = () => holderNodes.linkedInferenceChat(providerId, grant.id, binding, chatInput, new AbortController().signal)
  const first = await turn()
  expect(first.status).toBe(200)
  await first.text()
  expect(slot.signal.aborted).toBe(true)
  expect(local.reservation()).toMatchObject({ id: grant.id, requestsLeft: 0 })
  expect((await turn()).status).toBe(429)
  expect(chat).toHaveBeenCalledExactlyOnceWith('Bearer fixture-slot-key')
  await expect(wrongPeer(LINKED_INFERENCE_MODELS, [grant.id, binding], BY_ITSELF)).rejects.toThrow()
  await expect(holderNodes.linkedInferenceModels(providerId, grant.id, binding)).resolves.toMatchObject({ model, contextWindow, requestsLeft: 0 })
  await expect(holderNodes.linkedInferenceActive(providerId, grant.id, binding, holderNodes.linkedInferenceIdentity(providerId)!)).resolves.toBe(true)
  await expect(wrongPeer(LINKED_INFERENCE_RELEASE, [grant.id, binding], BY_ITSELF)).resolves.toBe(false)
  await expect(holderNodes.releaseLinkedInference(providerId, grant.id, binding)).resolves.toBe(true)
  expect(local.reservation()).toBeNull()
}, 15_000)

it.each(['cancel', 'revoke', 'expiry'] as const)('closes the pending provider stream after %s', async action => {
  const disconnected = vi.fn()
  const { binding, holderNodes, providerId, local, chat, endLink, use, wrongPeer } = await fixture((req, res) => {
    req.resume()
    res.once('close', disconnected)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(streamStart)
  })
  const grant = await holderNodes.requestLinkedInference(providerId, binding)
  const id = randomUUID()
  const args = [grant.id, binding, id]
  await expect(use(LINKED_INFERENCE_START, [...args, chatInput], BY_ITSELF)).resolves.toEqual({ status: 200, contentType: 'text/event-stream' })
  await expect(use(LINKED_INFERENCE_START, [grant.id, binding, randomUUID(), chatInput], BY_ITSELF)).rejects.toThrow()
  await expect(wrongPeer(LINKED_INFERENCE_CANCEL, args, BY_ITSELF)).rejects.toThrow()
  await expect(use(LINKED_INFERENCE_PULL, args, BY_ITSELF)).resolves.toEqual({ chunk: Buffer.from(streamStart).toString('base64') })
  expect(disconnected).not.toHaveBeenCalled()
  if (action === 'cancel') {
    await expect(use(LINKED_INFERENCE_CANCEL, args, BY_ITSELF)).resolves.toBe(true)
  } else if (action === 'revoke') {
    endLink()
  } else {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(grant.expiresAt + 1)
  }
  await expect(use(LINKED_INFERENCE_PULL, args, BY_ITSELF)).rejects.toThrow()
  await expect.poll(() => disconnected.mock.calls.length).toBe(1)
  await expect.poll(() => local.reservationUsage()?.cancelled).toBe(1)
  expect(chat).toHaveBeenCalledOnce()
}, 15_000)
