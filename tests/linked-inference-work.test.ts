import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Engine } from '../src/main/core/engine'
import { LINKED_BUILD_ENDED, LINKED_BUILD_WAIT, LinkedInferenceClient } from '../src/main/core/linked-inference-client'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { LocalInference } from '../src/main/local-inference'
import { RemoteAccess } from '../src/main/remote'
import { DESK_COLUMNS_FORMAT, readDesk } from '../src/shared/desks'
import { FILE_SCOPE_NOTICE } from '../src/shared/review-exits'
import support from '../docs/desks/support-triage.json'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { sharedData, testCheckout } from './shared-data'

const model = 'fixture-provider-model'
const normalModel = 'fixture-ordinary-model'
const deliveryFile = 'draft.md'
const requestedFile = 'dependencies.md'
const before = 'Original draft\n'
const after = 'Reviewed draft\n'
const desk = readDesk({
  ...support, id: 'linked-support-fixture', format: DESK_COLUMNS_FORMAT,
  seats: [...support.seats, {
    id: 'inspect', role: 'reviewer', name: 'Synthetic reviewer', instructions: 'Review the synthetic draft.',
  }],
  steps: [...support.steps, {
    id: 'review-team', title: 'Review team', questions: [{ id: 'select-reviewer', kind: 'seat', seat: 'inspect' }],
  }],
  columns: [
    { id: 'build', label: 'Build', kind: 'build', seat: 'triage' },
    { id: 'review', label: 'Review', kind: 'review', seat: 'inspect' },
    { id: 'approve', label: 'Approve', kind: 'approve' },
    { id: 'done', label: 'Done', kind: 'done' },
  ],
})

type Received = { authorization: string | undefined; body: unknown }

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-linked-desk-work-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  mkdirSync(profile)
  return profile
}

async function computer(dir = scratch()) {
  const ctx = new Context()
  let active = true
  const dispose = async () => {
    if (!active) return
    active = false
    await ctx.fiber.dispose()
  }
  cleanups.push(dispose)
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  return { ctx, dir, dispose }
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

function reply(index: number, needsFiles: boolean): string {
  const calls = [
    { name: 'read', arguments: { file_path: deliveryFile } },
    { name: 'edit', arguments: { file_path: deliveryFile, old_string: before.trim(), new_string: after.trim() } },
  ]
  const tool = needsFiles ? undefined : calls[index]
  const chunk = (delta: unknown, finishReason: string | null) => 'data: ' + JSON.stringify({
    id: `linked-work-fixture-${index}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }) + '\n\n'
  const answer = needsFiles ? JSON.stringify({ action: 'missing_allowed_file', files: [requestedFile] }) : 'Updated the draft for review.'
  const delta = tool === undefined ? { role: 'assistant', content: answer } : {
    role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + tool.name, type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }],
  }
  return chunk(delta, null) + chunk({}, tool === undefined ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n'
}

async function fixture(scenario: 'edit' | 'hold' | 'request-file' = 'edit') {
  const provider = await computer()
  const holder = await computer()
  const backend = createServer()
  cleanups.push(() => closeServer(backend))
  const requests: Received[] = []
  const disconnected = vi.fn()
  backend.on('request', (request, response) => {
    if (request.url === '/slots?fail_on_no_slot=1' && request.method === 'GET') {
      response.writeHead(200).end()
      return
    }
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.once('end', () => {
      try {
        const index = requests.length
        requests.push({ authorization: request.headers.authorization, body: JSON.parse(body) })
        if (scenario === 'hold') response.once('close', disconnected)
        else response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(reply(index, scenario === 'request-file'))
      } catch {
        response.writeHead(400).end()
      }
    })
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  const address = backend.address()
  if (address === null || typeof address === 'string') throw new Error('The fixture engine did not bind to loopback.')
  const slot = new AbortController()
  const route = async () => ({
    id: 'fixture-reservable', label: 'Reserved test model', model, contextWindow: 32_768,
    maxTokens: 8192, routeClass: 'local' as const, baseURL: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'fixture-owner-key',
    reserveSlot: () => ({ signal: slot.signal, apiKey: 'fixture-slot-key', release: () => slot.abort() }),
  })
  const inference = new LocalInference(async () => ({ model, route, reservationRoute: route }))
  await inference.start()
  cleanups.push(() => { inference.stop() })
  const remote = new RemoteAccess(provider.ctx, {
    dataDir: provider.dir, webRoot: join(provider.dir, 'web'), port: await freePort(),
  })
  cleanups.push(() => remote.dispose())
  await remote.setReach('local')
  await remote.enable()
  remote.configureLinkedInference(inference, async () => true)
  const providerNode = await linkComputers(holder.ctx.nodes, remote)
  await expect.poll(() => holder.ctx.nodes.list().find(node => node.id === providerNode.id), { timeout: 6_000 })
    .toMatchObject({ encrypted: true, state: 'online' })

  const { ctx, dir } = holder
  const ordinaryRoute = vi.fn(async () => { throw new Error('The ordinary route must not run for this linked task.') })
  const ordinaryChat = vi.fn(async function* () { throw new Error('The ordinary chat must not run for this linked task.') })
  ctx.effect(() => ctx.runtimes.add({
    id: 'fixture-ordinary', route: ordinaryRoute, chat: ordinaryChat, accessLevels: ['ask'],
    status: async () => ({ id: 'fixture-ordinary', label: 'Ordinary test model', local: true, where: 'This computer',
      state: 'ready', detail: 'Synthetic test', models: [normalModel], defaultModel: normalModel, actions: [] }),
  }))
  await ctx.runtimes.refresh('fixture-ordinary')
  await ctx.plugin(Engine, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, builderSpacingMs: 0 })

  // A bare parent keeps the project a plain folder even under a Git-backed temp root.
  const outside = join(dir, 'plain')
  mkdirSync(outside)
  execFileSync('git', ['init', '--bare', '--quiet', outside])
  const folder = join(outside, 'project')
  mkdirSync(folder)
  writeFileSync(join(folder, deliveryFile), before)
  if (scenario === 'request-file') {
    testCheckout(dir, folder)
    writeFileSync(join(folder, requestedFile), 'Tracked synthetic dependency.\n')
    execFileSync('git', ['add', '--', deliveryFile, requestedFile], { cwd: folder })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture files'], { cwd: folder })
  }
  const orgId = ctx.orgs.active()
  const project = ctx.projects.create({ orgId, name: 'Linked inference fixture' }, true)
  ctx.projects.setFolder(project.id, folder)
  ctx.projects.setReview(project.id, 'reviewer')
  ctx.projects.setAutoRun(project.id, false)
  const people = [
    ctx.bots.create({ orgId, name: 'Synthetic builder', role: 'builder', runtime: 'fixture-ordinary', model: normalModel, instructions: '' }),
    ctx.bots.create({ orgId, name: 'Synthetic reviewer', role: 'reviewer', runtime: 'codex', model: '', instructions: '' }),
  ]
  ctx.projects.setDesk(project.id, { id: desk.id, version: desk.version, name: desk.name, descriptor: desk },
    people.map((agent, index) => ({
      seat: desk.seats[index]!.id, agentId: agent.id, agentName: agent.name,
      nodeId: ctx.nodes.self().id, role: agent.role,
    })))
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Update the synthetic draft',
    prompt: `Read ${deliveryFile} and change Original draft to Reviewed draft.`, acceptance: 'The draft is updated.', files: [deliveryFile] })
  expect(ctx.projects.readyFolder(project.id)).toEqual(scenario === 'request-file'
    ? { path: folder, common: join(folder, '.git') } : { path: folder })
  expect(ctx.projects.taskStage(task)).toMatchObject({ kind: 'build', seat: { agentId: people[0]!.id, seat: 'triage' } })
  const client = new LinkedInferenceClient(ctx)
  cleanups.push(() => client.dispose())
  const detach = ctx.work.bindLinkedInference(client)
  cleanups.push(detach)
  await expect(client.request(project.id, 'triage', providerNode.id)).resolves.toMatchObject({
    reservation: { nodeId: providerNode.id, seatId: 'triage', model, contextWindow: 32_768 },
  })
  const selection = client.view(project.id).tasks?.find(candidate => candidate.id === task.id)?.selection
  if (!selection) throw new Error('The available task did not have a selection token.')
  const device = remote.status().devices.find(item => item.computer && item.fingerprint === ctx.nodes.self().fingerprint)
  if (!device) throw new Error('The linked Desk host was not pinned by the provider.')
  return { ctx, task, client, project, selection, folder, requests, ordinaryRoute, ordinaryChat, inference,
    disconnected, slot, revoke: () => remote.endLinkPermission(device.id) }
}

it('does not offer or prepare a linked inference start for a card held by Cloud', async () => {
  const { ctx, task, client, project, selection, requests } = await fixture()
  const held = ctx.projects.record(task.id, { cloudRunIntent: 'a'.repeat(64), dispatchState: 'held' })
  expect(client.view(project.id).tasks).toEqual([])
  expect(() => ctx.work.startWithLinkedInference(task.id, project.id, selection)).toThrow('reserved for Kernel Cloud')
  expect(ctx.projects.task(task.id, project.id)).toEqual(held)
  expect(ctx.work.states()).toEqual([])
  expect(requests).toEqual([])
})

it('edits a no-Git Desk delivery through Work and Engine using the reserved TLS model', async () => {
  const { ctx, task, project, selection, folder, requests, ordinaryRoute, ordinaryChat, inference, client } = await fixture()
  const invalidSelection = (selection.startsWith('a') ? 'b' : 'a') + selection.slice(1)
  expect(() => ctx.work.startWithLinkedInference(task.id, task.projectId, invalidSelection)).toThrow(LINKED_BUILD_WAIT)
  expect(ctx.projects.task(task.id, task.projectId)).toEqual(task)

  // A second window has changed what the first one offered to start.
  const updated = ctx.projects.updateTask(task.id, { prompt: `${task.prompt} Keep the same file.` })
  expect(updated.prompt).not.toBe(task.prompt)
  expect(() => ctx.work.startWithLinkedInference(task.id, task.projectId, selection)).toThrow(LINKED_BUILD_WAIT)
  expect(ctx.projects.task(task.id, task.projectId)).toEqual(updated)
  expect(ctx.work.states()).toEqual([])
  expect(requests).toEqual([])

  const refreshed = client.view(project.id).tasks?.find(candidate => candidate.id === task.id)?.selection
  if (!refreshed) throw new Error('The updated task did not have a selection token.')
  ctx.work.startWithLinkedInference(task.id, task.projectId, refreshed)
  await expect.poll(() => ctx.projects.task(task.id), { timeout: 10_000 }).toMatchObject({
    status: 'Review', observedRuntime: { model }, result: expect.stringContaining('Updated the draft for review.'),
  })
  const ready = ctx.projects.task(task.id)!
  expect(ctx.projects.taskStage(ready).kind).toBe('review')
  expect(ready.folderDeliveries).toMatchObject([{ runId: ready.attempt?.runId, files: [{
    path: deliveryFile, sha256: createHash('sha256').update(after).digest('hex'),
  }] }])
  expect(readFileSync(join(folder, deliveryFile), 'utf8')).toBe(after)
  expect([ready.worktree, ready.branch, ready.pr]).toEqual([undefined, undefined, undefined])
  expect(existsSync(join(folder, '.git'))).toBe(false)
  expect(requests).toHaveLength(3)
  for (const { authorization, body } of requests) {
    expect(authorization).toBe('Bearer fixture-slot-key')
    expect(body).toMatchObject({ model, stream: true })
  }
  expect(ordinaryRoute).not.toHaveBeenCalled()
  expect(ordinaryChat).not.toHaveBeenCalled()
  await expect.poll(() => inference.reservationUsage()).toMatchObject({ admitted: 3, completed: 3, upstreamRequests: 3 })
  await client.release(project.id)
}, 30_000)

it('halts a linked Desk build on provider revocation without invoking the ordinary model', async () => {
  const { ctx, task, selection, folder, requests, ordinaryRoute, ordinaryChat, inference, disconnected, slot, revoke } = await fixture('hold')
  ctx.work.startWithLinkedInference(task.id, task.projectId, selection)
  await expect.poll(() => requests.length, { timeout: 8_000 }).toBe(1)
  revoke()
  expect(slot.signal.aborted).toBe(true)
  await expect.poll(() => disconnected.mock.calls.length).toBe(1)
  await expect.poll(() => inference.reservationUsage()).toMatchObject({ admitted: 1, cancelled: 1, upstreamRequests: 1 })
  expect(ordinaryRoute).not.toHaveBeenCalled()
  expect(ordinaryChat).not.toHaveBeenCalled()
  await expect.poll(() => ({
    run: ctx.work.states().find(run => run.taskId === task.id),
    task: ctx.projects.task(task.id)?.status,
    dispatch: ctx.projects.task(task.id)?.dispatchState,
    requests: requests.length,
    ordinaryModelCalls: ordinaryRoute.mock.calls.length + ordinaryChat.mock.calls.length,
  }), { timeout: 10_000 }).toMatchObject({ run: undefined, task: 'Backlog', dispatch: 'held' })
  const stopped = ctx.projects.task(task.id)!
  expect(stopped).toMatchObject({ linkedInference: true, error: LINKED_BUILD_ENDED, waitNotice: LINKED_BUILD_WAIT })
  expect(stopped.folderDeliveries ?? []).toEqual([])
  expect(readFileSync(join(folder, deliveryFile), 'utf8')).toBe(before)
  expect(ordinaryRoute).not.toHaveBeenCalled()
  expect(ordinaryChat).not.toHaveBeenCalled()
  expect(requests).toHaveLength(1)
}, 30_000)

it('holds a completed linked turn if the provider revoked its reservation before Review', async () => {
  const { ctx, task, selection, folder, requests, ordinaryRoute, ordinaryChat, inference, slot } = await fixture()
  const turn = ctx.engine.turn.bind(ctx.engine)
  let revoked = false
  const engineTurn = vi.spyOn(ctx.engine, 'turn').mockImplementationOnce(async input => {
    const result = await turn(input)
    const reservation = inference.reservation()
    if (reservation === null) throw new Error('The fixture reservation ended before the Engine completed.')
    revoked = inference.revokeReservation(reservation.id)
    return result
  })
  cleanups.push(() => { engineTurn.mockRestore() })

  ctx.work.startWithLinkedInference(task.id, task.projectId, selection)
  await expect.poll(() => ({
    task: ctx.projects.task(task.id),
    run: ctx.work.states().find(run => run.taskId === task.id),
  }), { timeout: 10_000 }).toMatchObject({
    task: { status: 'Backlog', dispatchState: 'held', linkedInference: true,
      observedRuntime: { model }, error: LINKED_BUILD_ENDED, waitNotice: LINKED_BUILD_WAIT },
    run: undefined,
  })
  expect(revoked).toBe(true)
  expect(slot.signal.aborted).toBe(true)
  expect(ctx.projects.task(task.id)?.folderDeliveries ?? []).toEqual([])
  expect(readFileSync(join(folder, deliveryFile), 'utf8')).toBe(after)
  expect(requests).toHaveLength(3)
  expect(inference.reservationUsage()).toMatchObject({ admitted: 3, completed: 3, upstreamRequests: 3 })
  expect(ordinaryRoute).not.toHaveBeenCalled()
  expect(ordinaryChat).not.toHaveBeenCalled()
}, 30_000)

it('holds a linked Git Desk scope request for manual approval without consulting another model', async () => {
  const { ctx, task, selection, folder, requests, ordinaryRoute, ordinaryChat, inference } = await fixture('request-file')
  const consult = vi.spyOn(ctx.work, 'consult').mockRejectedValue(new Error('Scope approval must not use a model.'))
  cleanups.push(() => { consult.mockRestore() })

  ctx.work.startWithLinkedInference(task.id, task.projectId, selection)
  await expect.poll(() => ({
    task: ctx.projects.task(task.id),
    run: ctx.work.states().find(run => run.taskId === task.id),
  }), { timeout: 10_000 }).toMatchObject({
    task: { status: 'Backlog', dispatchState: 'held', linkedInference: true, files: [deliveryFile],
      observedRuntime: { model }, error: expect.stringContaining(FILE_SCOPE_NOTICE + `The builder requested "${requestedFile}".`) },
    run: undefined,
  })
  const held = ctx.projects.task(task.id)!
  expect(held.error).toContain('Review and approve the allowed files before restarting the linked build.')
  expect(held.scopeRetried).toBeUndefined()
  expect(held.folderDeliveries ?? []).toEqual([])
  expect(readFileSync(join(folder, deliveryFile), 'utf8')).toBe(before)
  expect(requests).toHaveLength(1)
  expect(inference.reservationUsage()).toMatchObject({ admitted: 1, completed: 1, upstreamRequests: 1 })
  expect(consult).not.toHaveBeenCalled()
  expect(ordinaryRoute).not.toHaveBeenCalled()
  expect(ordinaryChat).not.toHaveBeenCalled()
}, 30_000)

it('retains the linked reservation requirement after reopening the Work profile', async () => {
  const original = await computer()
  const project = original.ctx.projects.create({ orgId: original.ctx.orgs.active(), name: 'Interrupted linked project' })
  const task = original.ctx.projects.createTask({ projectId: project.id, name: 'Previously selected build' })
  original.ctx.projects.record(task.id, { linkedInference: true })
  await original.dispose()

  const reopened = await computer(original.dir)
  await reopened.ctx.plugin(Work, { dataDir: reopened.dir, builderSpacingMs: 0 })
  expect(reopened.ctx.projects.task(task.id)).toMatchObject({ linkedInference: true, status: 'Backlog' })
  expect(() => reopened.ctx.work.start(task.id)).toThrow(LINKED_BUILD_WAIT)
  expect(reopened.ctx.projects.task(task.id)).toMatchObject({ linkedInference: true, status: 'Backlog' })
  expect(reopened.ctx.work.states()).toEqual([])
})
