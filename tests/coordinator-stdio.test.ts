import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { build } from 'vite'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Coordinator } from '../src/coordinator/client'
import { callTool, tools } from '../src/coordinator/tools'
import { startMcp } from '../src/coordinator/mcp'

let server: Server
let sockets: WebSocketServer
let client: Coordinator
let directory: string
let peer: WebSocket
let port: number
const secret = 'private-token-never-print'
let pairs: unknown[]
let calls: { method: string; args: unknown[] }[]
let connections: string[]
let initialSeq: number
let appVersion: string
const router = { nodeId: 'router-id', name: 'Router', moves: true }
let projectRouter: typeof router | undefined
let projectRemovalError: string | undefined
const workOrder = { agent: { id: 'agent', name: 'Builder' }, folder: '/work/task', instructions: 'Build the task.' }
let pendingOrder: typeof workOrder | null
let workError: string | undefined
let stoppingTask: (typeof task & { ownerNode: string; ownerName?: string; reviewNotice?: string }) | undefined
let unavailableStatus: string[]
let unavailableHome: boolean
const task = { id: 'task-id', code: 'TASK-1', name: 'Build', status: 'Backlog', projectId: 'project' }
const movedTask = { ...task, id: 'moved-task', code: 'TASK-2', ownerName: 'Other computer', pin: { nodeId: 'other-id' }, rebalanceNotice: 'Moved to Other computer because its builder is idle.' }
const draft = { project: 'project', name: 'Next', prompt: 'Do it' }
const question = { id: 'question', taskId: task.id, text: 'Which color should we use?' }
const ruleProposal = {
  id: 'rule', taskId: task.id, text: 'Record test results.',
  action: { kind: 'accept-rule', label: 'Accept', rule: 'Record test results.' },
}
const learningNotes = [
  { id: 'rule', category: 'Rules', updatedAt: 100, body: 'Record test results.' },
  { id: 'lesson', category: 'Lessons', updatedAt: 200, body: 'Check the exit code.\nSeen in: TASK-1' },
  { id: 'result', category: 'Learned', updatedAt: 100, body: 'Task result.' },
]
const learningTasks = Array.from({ length: 10 }, (_, index) => ({
  id: `done-${index}`, projectId: 'learning-project', status: 'Done', statusAt: 95 + index + Number(index >= 5),
  reviewRounds: index < 2 || index === 6 ? 1 : 0,
}))
const image = { id: 'a'.repeat(64), name: 'board.png', width: 1280, height: 800 }
const pngData = 'iVBORw0KGgoAAAANSUhEUg=='
const longReviewNote = 'a'.repeat(3_000) + 'truncated text'
const changes = [{ path: 'src/example.ts', added: 2, removed: 1 }]
const capturedTask = {
  ...task, status: 'Review', result: 'Implemented the change.', reviewNotice: 'Waiting for you',
  reviews: [
    { round: 1, state: 'sent back', agentName: 'Reviewer', nodeName: 'Other computer', note: 'Add coverage.\nCheck the empty case.', finishedAt: 100 },
    { round: 2, state: 'reviewing', note: longReviewNote },
  ],
  proof: [
    { status: 'passed', label: 'Screenshot 1', at: 200, image, command: 'npm run shot -- --size 1280x800 --view board --out old.png' },
    { status: 'passed', label: 'Screenshot 2', at: 100, image: { id: 'b'.repeat(64), name: 'home.png', width: 960, height: 600 },
      capture: { taskId: task.id, taskCode: task.code, attemptId: 'task-id:2', runNumber: 2, computer: 'other-id', shot: { size: '960x600', view: 'home', chat: 'open' } } },
    { status: 'failed', label: 'Screenshot 3', at: 300 },
  ],
}
beforeEach(async () => {
  pairs = []; calls = []; connections = []
  initialSeq = 1
  appVersion = '0.1.1234'
  projectRouter = undefined
  projectRemovalError = undefined
  pendingOrder = null
  workError = undefined
  stoppingTask = undefined
  unavailableStatus = []
  unavailableHome = false
  directory = await mkdtemp(join(tmpdir(), 'coordinator-'))
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const pairing = JSON.parse(body)
    pairs.push(pairing)
    if (pairing.code === 'agent-' + 'a'.repeat(43)) {
      res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'This invitation was already used.' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: secret }))
  })
  sockets = new WebSocketServer({ server, path: '/ws' })
  sockets.on('connection', (socket, req) => {
    expect(req.headers.authorization).toBe(`Bearer ${secret}`)
    connections.push(req.url!)
    peer = socket
    socket.send(JSON.stringify({ hello: { seq: initialSeq, boot: 'boot' } }))
    if (connections.length > 1) socket.send(JSON.stringify({ seq: 3, event: { type: 'task/milestone', code: 'TASK-1', milestone: 'done' } }))
    socket.on('message', raw => {
      const message = JSON.parse(String(raw))
      calls.push(message)
      if (message.method.startsWith('work.')) {
        const result = message.method === 'work.next' ? pendingOrder
          : message.method === 'work.handInExact' && workError === undefined ? { status: 'submitted', assignmentId: message.args[0] } : undefined
        socket.send(JSON.stringify({ id: message.id, result, error: workError }))
        return
      }
      if (message.method === 'nodes.call' && message.args[1] === 'bots.update') return
      if (message.method === 'projects.remove' && projectRemovalError) {
        socket.send(JSON.stringify({ id: message.id, error: projectRemovalError }))
        return
      }
      if (message.method === 'tasks.stop' && message.args[0] === stoppingTask?.id) return
      if ((message.method === 'projects.sparky.overview' && unavailableStatus.includes(message.args[0]))
        || (message.method === 'home.summary' && unavailableHome)) {
        socket.send(JSON.stringify({ id: message.id, error: 'This device can only look.' }))
        return
      }
      const results: Record<string, unknown> = {
        'projects.list': [{ id: 'other-project', name: 'Other project', router }, { id: 'project', name: 'Test project', router: projectRouter }],
        'projects.sparky.overview': message.args[0] === 'project' ? {
          merged: [{ taskId: 'merged', code: 'TASK-3', name: 'Shipped', at: 900 }],
          running: [
            { taskId: 'live', code: 'TASK-4', name: 'Building', agent: 'Builder', computer: 'Other computer', state: 'working' },
            { taskId: 'queued', code: 'TASK-5', name: 'Waiting for a builder', agent: 'Builder', computer: 'This computer', state: 'queued' },
            { taskId: 'idle', code: 'TASK-6', name: 'Moved by hand', agent: 'Builder', computer: 'This computer', state: 'idle' },
          ],
          groups: [
            { decision: 'checks', items: [{ taskId: 'task-id', code: 'TASK-1', name: 'Build', reason: 'Checks failed.', causeCode: 'checks-failed', since: 500, repairing: false, personAction: 'Send back from the task card.' }] },
            { decision: 'running', items: [{ taskId: 'retry', reason: 'The merge runs again by itself.', causeCode: 'merge-check-timeout', since: 600, repairing: true }] },
          ],
          failures: 'Merge blocks: checks failed (1 occurrence)',
        } : { merged: [], running: [], groups: [] },
        'nodes.load': { latest: { cores: 4, loadAverage: [2, 1, 0.5] } },
        'nodes.builderStatus': { cores: 4, running: 1, limit: 2, setting: 2 },
        'home.summary': { projects: [
          { projectId: 'project', total: 10, done: 7, review: 1 },
          { projectId: 'other-project', total: 4, done: 3, review: 0 },
          { projectId: 'hidden-project', total: 55, done: 0, review: 23 },
        ] },
        'tasks.list': message.args[0] === 'learning-project' ? learningTasks : message.args[0] === 'project' ? [stoppingTask ?? capturedTask, movedTask] : [],
        'tasks.diff': changes,
        'knowledge.notes': message.args[0] === 'project:learning-project' ? learningNotes.map(({ body: _, ...note }) => note) : [],
        'knowledge.read': message.args[0] === 'project:learning-project' ? learningNotes.find(note => note.id === message.args[1]) : undefined,
        'coordination.get': { messages: [
          { ...question, to: 'person' },
          { ...ruleProposal, to: 'person' },
          { ...ruleProposal, id: 'settled-rule', to: 'person', ok: true },
          { ...question, id: 'lead-question', to: 'lead' },
        ] },
        'proof.image': pngData,
        'nodes.self': { id: 'local-id', name: 'This computer', version: appVersion },
        'nodes.list': [{ id: 'other-id', name: 'Other computer', version: '0.2.1240', state: 'offline', lastSeenAt: 700 }],
        'bots.list': [{ id: 'agent', name: 'Builder' }],
        'nodes.call': [{ id: 'remote-agent', name: 'Remote builder' }],
      }
      socket.send(JSON.stringify({ id: message.id, result: results[message.method] ?? task }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port
  client = new Coordinator(port, join(directory, 'token.json'))
})
afterEach(async () => {
  client.close()
  for (const socket of sockets.clients) socket.terminate()
  await new Promise<void>(resolve => sockets.close(() => resolve()))
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(directory, { recursive: true, force: true })
})

it('does not open a socket when stdio closes while the pairing file is being read', async () => {
  await client.pair('123456')
  const input = new PassThrough()
  startMcp(client, input, new PassThrough())
  const connecting = client.connect()
  input.emit('end')
  await expect(connecting).rejects.toThrow('Coordinator stopped')
  expect(connections).toEqual([])
})
it('reports send-back counts for the requested project’s rules and lessons', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'learning', { project: 'learning-project' })).toEqual([
    {
      text: 'Record test results.', at: 100, before: { finished: 5, sentBack: 2 }, after: { finished: 5, sentBack: 1 },
      enough: true, sentence: 'After this note 1 of 5 tasks were sent back; before it 2 of 5.',
    },
    {
      text: 'Check the exit code.', at: 200, before: { finished: 10, sentBack: 3 }, after: { finished: 0, sentBack: 0 },
      enough: false, sentence: 'Not enough tasks yet to tell.',
    },
  ])
  expect(await callTool(client, 'learning', { project: 'project' })).toEqual([])
})

it('returns the task result, changes and reviewer notes in oldest-first order', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'task_result', { project: 'project', task: 'TASK-1' })).toEqual({
    result: 'Implemented the change.',
    changes,
    reviews: [
      { round: 1, state: 'sent back', reviewer: 'Reviewer', computer: 'Other computer', note: 'Add coverage.\nCheck the empty case.', finishedAt: '1970-01-01T00:00:00.100Z' },
      { round: 2, state: 'reviewing', note: 'a'.repeat(3_000) + ' …' },
    ],
    notice: 'Waiting for you',
  })
  expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.diff', args: [task.id] }))
})

it('returns an empty review list when a task has no reviews', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'task_result', { project: 'project', task: 'TASK-2' })).toEqual({
    result: 'No result yet.',
    changes,
    reviews: [],
  })
})

it('names the linked computer when a forwarded request times out', async () => {
  await client.pair('123456')
  await client.connect()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const message = client.call('nodes.call', ['other-id', 'bots.update', ['builder', { name: 'Updated builder' }]])
      .catch((error: Error) => error.message)
    await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'nodes.list' })))
    await client.call('nodes.self')
    await vi.advanceTimersByTimeAsync(30_000)
    const notice = await message
    expect(notice).toBe("Other computer did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying.")
    expect(notice).not.toMatch(/This computer|PerkOS/)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['other-id', 'Other computer', 'Other computer'],
  ['other-id', undefined, 'other-id'],
  ['local-id', 'This computer', undefined],
])('reports a task stop timeout for owner %s with name %s', async (ownerNode, ownerName, computer) => {
  stoppingTask = { ...task, ownerNode, ownerName }
  await client.pair('123456')
  await client.connect()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const message = callTool(client, 'task_stop', { project: 'project', task: task.code })
      .catch((error: Error) => error.message)
    await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.stop', args: [task.id] })))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await message).toBe(computer
      ? `${computer} did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying.`
      : 'PerkOS did not answer in time. The request may still have been applied. Read the board before retrying.')
  } finally {
    vi.useRealTimers()
  }
})

it('pairs with coordinate scope, keeps the token private and saves mode 600, including on re-pair', async () => {
  const first = await callTool(client, 'pair', { code: '123456' })
  await chmod(join(directory, 'token.json'), 0o644)
  const second = await client.pair('123456', 'My helper')
  expect(JSON.stringify([first, second])).not.toContain(secret)
  expect(pairs).toEqual([{ code: '123456', name: 'Claude coordinator', scope: 'coordinate', mcp: true }, { code: '123456', name: 'My helper', scope: 'coordinate', mcp: true }])
  expect((await stat(join(directory, 'token.json'))).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(join(directory, 'token.json'), 'utf8')).token).toBe(secret)
})
it('forwards a one-time invitation key and reports the app’s pairing refusal', async () => {
  const code = 'agent-' + 'a'.repeat(43)
  await expect(callTool(client, 'pair', { code })).rejects.toThrow('This invitation was already used.')
  expect(pairs).toMatchObject([{ code, mcp: true }])
})

it.each(['Other project', 'test project', 'Test project '])('refuses deletion with the name %j without calling projects.remove', async name => {
  await client.pair('123456')
  await expect(callTool(client, 'project_remove', { project: 'project', name })).rejects.toThrow('The project ID and exact name did not match.')
  expect(calls.map(call => call.method)).toEqual(['projects.list'])
})

it('calls projects.remove when the project ID and exact name match', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'project_remove', { project: 'project', name: 'Test project' })).toBe('Project deleted.')
  expect(calls.map(({ method, args }) => ({ method, args }))).toEqual([
    { method: 'projects.list', args: [] },
    { method: 'projects.remove', args: ['project'] },
  ])
})

it('preserves the app refusal when deleting a project', async () => {
  await client.pair('123456')
  projectRemovalError = 'To let this coordinator delete projects, turn on May delete projects under Devices in Settings.'
  await expect(callTool(client, 'project_remove', { project: 'project', name: 'Test project' }))
    .rejects.toHaveProperty('message', projectRemovalError)
})

it('takes a work order that appears while waiting', async () => {
  await client.pair('123456')
  const waiting = callTool(client, 'work_next', { wait_seconds: 4 })
  await expect.poll(() => calls.map(call => call.method)).toEqual(['work.next'])
  pendingOrder = workOrder
  expect(await waiting).toEqual(workOrder)
  expect(calls.map(call => call.method)).toEqual(['work.next', 'work.next'])
})

it('reports when no work order arrives before the wait ends', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'work_next', { wait_seconds: 1 })).toBe('No task is waiting.')
  expect(calls.map(call => call.method)).toEqual(['work.next'])
  await expect(callTool(client, 'work_next', { wait_seconds: 601 })).rejects.toThrow('Provide a valid wait_seconds.')
})

it('forwards the summary and release reason to the app', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'work_hand_in', { summary: 'Updated the menu.' })).toBe('Task handed in.')
  expect(await callTool(client, 'work_release', { reason: 'The required file is missing.' })).toBe('Task released.')
  expect(calls.map(({ method, args }) => ({ method, args }))).toEqual([
    { method: 'work.handIn', args: ['Updated the menu.'] },
    { method: 'work.release', args: ['The required file is missing.'] },
  ])
})

it('submits an exact task assignment without falling back when Runtime lacks the exact call', async () => {
  await client.pair('123456')
  const assignmentId = 'f91bf9b9-b34d-4345-9bee-bc482f3712b3'
  const input = { summary: 'Updated the menu.', assignment_id: assignmentId }
  expect(await callTool(client, 'work_hand_in', input)).toEqual({ status: 'submitted', assignmentId })
  workError = 'Unknown call work.handInExact.'
  await expect(callTool(client, 'work_hand_in', input)).rejects.toThrow(workError)
  expect(calls.map(({ method, args }) => ({ method, args }))).toEqual([
    { method: 'work.handInExact', args: [assignmentId, input.summary] },
    { method: 'work.handInExact', args: [assignmentId, input.summary] },
  ])
})

it('sends task_create and task_send_back using project-scoped waits', async () => {
  await client.pair('123456')
  await callTool(client, 'task_create', { project: 'project', name: 'Next', prompt: 'Do it', agent: 'agent', computer: 'computer', priority: 'High', waits: ['TASK-1'] })
  await callTool(client, 'task_note', { project: 'project', task: 'TASK-1', note: 'Use blue' })
  expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.note', args: ['task-id', 'Use blue'] }))
  await callTool(client, 'task_send_back', { project: 'project', task: 'TASK-1', note: 'Fix it' })
  expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.create', args: [{ projectId: 'project', name: 'Next', prompt: 'Do it', agentId: 'agent', ownerNode: 'computer', priority: 'High', parents: ['TASK-1'] }] }))
  expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.sendBack', args: ['task-id', 'Fix it'] }))
})
it('forwards a stable task creation request without falling back to ordinary creation', async () => {
  await client.pair('123456')
  const request_id = 'next-report-001'
  await callTool(client, 'task_create', { ...draft, request_id })
  await callTool(client, 'task_create', { ...draft, request_id })
  const forwarded = calls.filter(call => call.method.startsWith('tasks.create'))
  expect(forwarded.map(({ method, args }) => ({ method, args }))).toEqual(Array.from({ length: 2 }, () => ({
    method: 'tasks.createOnce', args: [{ projectId: 'project', name: 'Next', prompt: 'Do it' }, request_id],
  })))
})

it('lets a router that moves tasks place a task with no assignment', async () => {
  projectRouter = router
  await client.pair('123456')
  await callTool(client, 'task_create', draft)
  expect(calls).toContainEqual(expect.objectContaining({
    method: 'tasks.create', args: [{ projectId: 'project', name: 'Next', prompt: 'Do it' }],
  }))
})

it.each([
  { label: 'has no router', settings: undefined },
  { label: 'has moves off', settings: { ...router, moves: false } },
])('refuses a new task without an assignment when the project $label', async ({ settings }) => {
  projectRouter = settings
  await client.pair('123456')
  await expect(callTool(client, 'task_create', draft)).rejects.toThrow('This project has no router that moves tasks.')
  expect(calls.some(call => call.method === 'tasks.create')).toBe(false)
})

it('accepts a computer alone and passes explicit pin and unpin choices', async () => {
  await client.pair('123456')
  await callTool(client, 'task_create', { ...draft, computer: 'computer' })
  await callTool(client, 'task_create', { ...draft, agent: 'agent', computer: 'computer', pin: true })
  await callTool(client, 'task_update', { project: 'project', task: 'TASK-1', pin: false })
  expect(calls.filter(call => call.method === 'tasks.create').map(call => call.args)).toEqual([
    [{ projectId: 'project', name: 'Next', prompt: 'Do it', ownerNode: 'computer' }],
    [{ projectId: 'project', name: 'Next', prompt: 'Do it', agentId: 'agent', ownerNode: 'computer', pin: true }],
  ])
  expect(calls).toContainEqual(expect.objectContaining({ method: 'tasks.update', args: ['TASK-1', { pin: false }, 'project'] }))
  await expect(callTool(client, 'task_update', { project: 'project', task: 'TASK-1', pin: 'false' })).rejects.toThrow('Provide a valid pin.')
})

it('refuses an agent without its computer', async () => {
  projectRouter = router
  await client.pair('123456')
  await expect(callTool(client, 'task_create', { ...draft, agent: 'agent' })).rejects.toThrow('Give the computer of that agent too.')
  expect(calls).toEqual([])
})

it('reads open questions by default and open rule proposals when requested', async () => {
  await client.pair('123456')
  const input = { project: 'project' }
  const questions = [{ id: question.id, task: task.id, text: question.text }]
  expect(await callTool(client, 'sparky_questions', input)).toEqual(questions)
  expect(await callTool(client, 'sparky_questions', { ...input, rules: false })).toEqual(questions)
  expect(await callTool(client, 'sparky_questions', { ...input, rules: true })).toEqual([
    { id: ruleProposal.id, task: task.id, text: ruleProposal.text, action: ruleProposal.action },
  ])
})

it('shows pins and move notices on the board when present', async () => {
  await client.pair('123456')
  const board = await callTool(client, 'board', { project: 'project' }) as Array<Record<string, unknown>>
  expect(board[0]).not.toHaveProperty('pinned')
  expect(board[0]).not.toHaveProperty('moved')
  expect(board[1]).toMatchObject({ code: 'TASK-2', computer: 'Other computer', pinned: true, moved: movedTask.rebalanceNotice })
})

it.each(['Waiting for you: checks: Tests', 'Approved by the person.'])('keeps an old review alert in the result history for a Done task (%s)', async notice => {
  await client.pair('123456')
  stoppingTask = { ...task, status: 'Done', ownerNode: 'local-id', reviewNotice: notice }
  const board = await callTool(client, 'board', { project: 'project' }) as Array<Record<string, unknown>>
  expect(board[0]).toMatchObject({ status: 'Done' })
  expect(board[0]?.notice).toBeUndefined()
  expect(await callTool(client, 'task_result', { project: 'project', task: task.code })).toMatchObject({ notice })
  stoppingTask.status = 'Review'
  expect(await callTool(client, 'board', { project: 'project' })).toMatchObject([{ status: 'Review', notice }, { id: movedTask.id }])
})

it('lists task card captures by code with shot details and scopes capture calls to the project', async () => {
  await client.pair('123456')
  const input = { project: 'project', task: 'TASK-1' }
  expect(await callTool(client, 'task_captures', input)).toEqual({ captures: [
    expect.objectContaining({ taskId: task.id, taskCode: task.code, status: 'passed', at: 100, attemptId: 'task-id:2', runNumber: 2, computer: 'other-id', shot: { size: '960x600', view: 'home', chat: 'open' }, width: 960, height: 600 }),
    expect.objectContaining({ ...image, shot: { size: '1280x800', view: 'board' }, attemptId: null }),
  ] })
  expect(await callTool(client, 'task_captures', { ...input, task: 'TASK-2' })).toEqual({ captures: [], note: 'This task has no proof captures.' })
  await expect(callTool(client, 'task_captures', { ...input, project: 'other-project' })).rejects.toThrow('was not found')
  await expect(callTool(client, 'task_capture', { ...input, project: 'other-project', image: image.id })).rejects.toThrow('was not found')
  await expect(callTool(client, 'task_capture', { ...input, image: 'c'.repeat(64) })).rejects.toThrow('not proof')
  expect(calls.map(call => call.method)).not.toContain('proof.image')
})

it('waits for a matching milestone, leaves unmatched events queued and times out', async () => {
  await client.pair('123456')
  await client.connect()
  const waiting = client.wait(['TASK-1'], ['done'], 1000)
  peer.send(JSON.stringify({ seq: 2, event: { type: 'task/milestone', code: 'TASK-2', milestone: 'done' } }))
  peer.send(JSON.stringify({ seq: 3, event: { type: 'task/milestone', code: 'TASK-1', milestone: 'done' } }))
  expect(await waiting).toEqual([expect.objectContaining({ code: 'TASK-1' })])
  expect(await client.wait(['any'], ['any'], 1000)).toEqual([expect.objectContaining({ code: 'TASK-2' })])
  expect(await client.wait([], [], 5)).toBe('Timed out. No matching milestones.')
})
it('reconnects with since and boot and returns replayed milestones', async () => {
  await client.pair('123456')
  await client.connect()
  const waiting = client.wait(['TASK-1'], ['done'], 3000)
  peer.send(JSON.stringify({ seq: 2, event: { type: 'other' } }))
  peer.close()
  expect(await waiting).toEqual([expect.objectContaining({ milestone: 'done' })])
  expect(connections).toEqual(['/ws', '/ws?since=2&boot=boot'])
})
it('offers no approval or merge tools and gives an actionable unpaired error', async () => {
  expect(tools.some(t => /approve|merge/.test(t.name))).toBe(false)
  await expect(callTool(client, 'approve', {})).rejects.toThrow('tools/list')
  await expect(callTool(client, 'list_projects', {})).rejects.toThrow('Pair first using the invitation prompt from Settings → Devices.')
})
it('starts a fresh session when paired again while connected', async () => {
  await client.pair('123456')
  await client.connect()
  const waiting = client.wait([], [], 1000)
  await client.pair('123456', 'Replacement')
  expect(await waiting).toBe('Event history expired. Read the board, then wait again.')
  await client.connect()
  expect(connections).toEqual(['/ws', '/ws'])
})
it('replays after disconnecting at sequence zero and omits the cursor on its first connection', async () => {
  initialSeq = 0
  await client.pair('123456')
  await client.connect()
  const waiting = client.wait(['TASK-1'], ['done'], 3000)
  peer.close()
  expect(await waiting).toEqual([expect.objectContaining({ milestone: 'done' })])
  expect(connections).toEqual(['/ws', '/ws?since=0&boot=boot'])
})
it('asks to reconcile the board when the server resets event history', async () => {
  await client.pair('123456')
  await client.connect()
  const waiting = client.wait([], [], 1000)
  peer.send(JSON.stringify({ reset: true, seq: 5, boot: 'new-boot' }))
  expect(await waiting).toBe('Event history expired. Read the board, then wait again.')
})
it('discovers computer IDs and lists agents locally or on a linked computer', async () => {
  await client.pair('123456')
  expect(await callTool(client, 'list_agents', {})).toMatchObject({ computer: 'local-id', agents: [{ id: 'agent' }], computers: [{ id: 'local-id', version: 'v0.1.1234', buildStatus: '6 builds behind' }, { id: 'other-id', version: 'v0.2.1240', buildStatus: 'Up to date' }] })
  expect(await callTool(client, 'list_agents', { computer: 'local-id' })).toMatchObject({ agents: [{ id: 'agent' }] })
  expect(await callTool(client, 'list_agents', { computer: 'other-id' })).toMatchObject({ agents: [{ id: 'remote-agent' }] })
  expect(calls).toContainEqual(expect.objectContaining({ method: 'nodes.call', args: ['other-id', 'bots.list', []] }))
})

it('announces a changed tool list once after restart and MCP initialization', async () => {
  const toolListFile = join(directory, 'tool-list')
  const oldTools = tools.filter(tool => !['sparky_chat', 'sparky_confirm'].includes(tool.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
  const oldSignature = createHash('sha256').update(JSON.stringify(oldTools)).digest('hex')
  const open = () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const messages: Record<string, any>[] = []
    output.on('data', chunk => { messages.push(JSON.parse(String(chunk))) })
    const lines = startMcp(new Coordinator(port), input, output, { toolListFile })
    const send = (method: string, id?: number) => input.write(JSON.stringify({ jsonrpc: '2.0', method, id }) + '\n')
    send('initialize', 1)
    return { messages, send, close: () => lines.close() }
  }

  const first = open()
  first.send('notifications/initialized')
  expect(first.messages).toHaveLength(1)
  expect(await readFile(toolListFile, 'utf8')).toMatch(/^[a-f0-9]{64}$/)
  first.close()

  await writeFile(toolListFile, oldSignature)
  const restarted = open()
  expect(restarted.messages).toEqual([expect.objectContaining({ id: 1, result: expect.objectContaining({ capabilities: { tools: { listChanged: true } } }) })])
  restarted.send('notifications/initialized')
  restarted.send('notifications/initialized')
  expect(restarted.messages.slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }])
  restarted.send('tools/list', 2)
  expect(restarted.messages[2]?.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(['sparky_chat', 'sparky_confirm']))
  restarted.close()

  const unchanged = open()
  unchanged.send('notifications/initialized')
  expect(unchanged.messages).toHaveLength(1)
  unchanged.close()
})

it('keeps its startup build and reads the updated installation’s tool catalog', async () => {
  const archive = join(directory, 'app.asar')
  const outDir = join(archive + '.unpacked', 'out', 'coordinator')
  const entry = join(outDir, 'index.cjs')
  const manifest = join(archive, 'package.json')
  await mkdir(archive)
  await writeFile(manifest, JSON.stringify({ version: appVersion }))
  await build({ configFile: resolve('coordinator.vite.config.ts'), build: { outDir, emptyOutDir: true }, logLevel: 'silent' })
  const catalog = JSON.parse(execFileSync(process.execPath, [entry, '--tool-catalog'], { encoding: 'utf8', timeout: 5000 }))
  expect(catalog).toEqual({ version: appVersion, toolNames: tools.map(tool => tool.name) })

  const child = spawn(process.execPath, [entry, String(port), 'test'], { env: { ...process.env, XDG_CONFIG_HOME: directory } })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const responses = lines[Symbol.asyncIterator]()
  const send = async (id: number, method: string, params?: unknown) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    const reply = await responses.next()
    if (reply.done) throw new Error('Coordinator closed before answering.')
    const message = JSON.parse(reply.value)
    expect(message.id).toBe(id)
    return message.result
  }
  try {
    expect(await send(1, 'initialize')).toMatchObject({ serverInfo: { version: '0.1.1234' } })
    expect(await send(2, 'tools/call', { name: 'pair', arguments: { code: '123456' } })).not.toHaveProperty('isError')
    const same = await send(3, 'tools/call', { name: 'overview' })
    expect(JSON.parse(same.content[0].text).summary).toMatch(/^1 items need you, including TASK-1/)

    appVersion = '0.2.1241'
    await writeFile(manifest, JSON.stringify({ version: appVersion }))
    const currentCatalog = { version: appVersion, toolNames: [...catalog.toolNames, 'future_tool'] }
    await writeFile(entry, `process.stdout.write(${JSON.stringify(JSON.stringify(currentCatalog))})\n`)
    const stale = await send(4, 'tools/call', { name: 'overview' })
    expect(JSON.parse(stale.content[0].text).summary.split('\n').slice(0, 3)).toEqual([
      'The PerkOS app (v0.2.1241) is newer than this coordinator (v0.1.1234).',
      'This coordinator lacks future_tool.',
      'Restart the PerkOS coordinator connection to load the current tools.',
    ])
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
    await closed
  }
}, 15_000)

it('uses only visible board progress when a device cannot read any live project status', async () => {
  await client.pair('123456')
  unavailableStatus = ['project', 'other-project']
  const answer = await callTool(client, 'overview', {}) as Record<string, unknown>
  expect(answer.summary).toContain('Live status is unavailable for 2 of 2 visible projects.')
  expect(answer.summary).toContain('4 open tasks, including 1 in Review, and 10 Done.')
  expect(answer.summary).not.toMatch(/(0 tasks are running|Nothing reported needs your decision|There are no merges to report)/)
  expect(answer).toMatchObject({ running: [], needsPerson: [], boardProgress: [
    { project: { id: 'other-project', name: 'Other project' }, open: 1, review: 0, done: 3 },
    { project: { id: 'project', name: 'Test project' }, open: 3, review: 1, done: 7 },
  ] })
  expect(calls.filter(call => call.method === 'home.summary')).toHaveLength(1)
  expect(calls.some(call => call.method === 'tasks.list')).toBe(false)

  unavailableHome = true
  const unavailable = await callTool(client, 'overview', {}) as Record<string, unknown>
  expect(unavailable.summary).toContain('Live status is unavailable')
  expect(unavailable.summary).not.toContain('0 tasks are running')
  expect(unavailable).not.toHaveProperty('boardProgress')
})

it('keeps confirmed live details separate from board progress in other projects', async () => {
  await client.pair('123456')
  unavailableStatus = ['other-project']
  const answer = await callTool(client, 'overview', {})
  expect(answer).toMatchObject({
    summary: expect.stringContaining('Live details cover 1 of 2 visible projects.'),
    running: expect.arrayContaining([{ project: { id: 'project', name: 'Test project' }, taskId: 'live',
      code: 'TASK-4', name: 'Building', state: 'working', computer: 'Other computer', agent: 'Builder', phase: 'build' }]),
    boardProgress: [{ project: { id: 'other-project', name: 'Other project' }, open: 1, review: 0, done: 3 }],
  })
  unavailableStatus = []
  const complete = await callTool(client, 'overview', {})
  expect(complete).not.toHaveProperty('boardProgress')
  expect(calls.filter(call => call.method === 'home.summary')).toHaveLength(1)
})

it('speaks newline-delimited MCP without printing the token and allows calls while waiting', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let printed = ''
  const replies: Record<string, any>[] = []
  output.on('data', chunk => { printed += String(chunk); replies.push(...String(chunk).trim().split('\n').map(line => JSON.parse(line))) })
  const lines = startMcp(client, input, output)
  const send = (id: number, method: string, params?: unknown): void => { input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') }
  const response = async (id: number): Promise<Record<string, any>> => {
    await expect.poll(() => replies.find(r => r.id === id)).toBeDefined()
    return replies.find(r => r.id === id)!
  }
  send(1, 'initialize')
  const initialized = (await response(1)).result
  expect(initialized.capabilities).toEqual({ tools: {} })
  expect(initialized.instructions.split('\n\n')).toHaveLength(3)
  expect(initialized.instructions).toMatch(/^Call overview first/)
  expect(initialized.instructions).toContain('support_help')
  expect(initialized.instructions).toMatch(/Sparky[\s\S]*Backlog[\s\S]*In progress[\s\S]*Review[\s\S]*Done/)
  expect(initialized.instructions).toContain('Never approve work, merge it, or change access or permissions.')
  expect(initialized.instructions).toContain('Use workload for charts.')
  expect(initialized.instructions).toMatch(/May work on tasks.*builder on the board.*work_next.*work_hand_in.*work_release/)
  send(2, 'tools/call', { name: 'pair', arguments: { code: '123456' } })
  expect((await response(2)).result.isError).toBeUndefined()
  send(3, 'tools/call', { name: 'wait_for', arguments: { milestones: ['merged'], timeout_ms: 2000 } })
  send(4, 'tools/list')
  const listed: Array<{ name: string; description: string }> = (await response(4)).result.tools
  expect(listed.find(t => t.name === 'task_create')).toMatchObject({
    inputSchema: { required: ['project', 'name', 'prompt'], properties: { pin: { type: 'boolean' } } },
  })
  expect(listed.find(t => t.name === 'project_remove')).toMatchObject({
    inputSchema: { required: ['project', 'name'], properties: { project: { type: 'string' }, name: { type: 'string' } } },
  })
  expect(listed.some(t => /approve|merge/.test(t.name))).toBe(false)
  expect(listed.find(t => t.name === 'overview')?.description).toContain('Use workload for charts.')
  expect(listed.map(t => t.name)).toEqual(expect.arrayContaining(['work_next', 'work_hand_in', 'work_release', 'work_handoff_respond']))
  expect(initialized.instructions).toContain('include_handoffs')
  expect(listed.find(t => t.name === 'work_next')).toMatchObject({ inputSchema: { properties: { include_handoffs: { type: 'boolean' } } } })
  send(5, 'tools/call', { name: 'overview', arguments: {} })
  const overview = JSON.parse((await response(5)).result.content[0].text)
  expect(overview.summary).toContain('TASK-1 (Send back from the task card)')
  expect(overview.summary).toContain('1 tasks are running on Other computer and 1 are queued. 1 task is idle in In progress.')
  expect(overview.summary).not.toContain('\n')
  expect(overview).toMatchObject({
    needsPerson: [{ code: 'TASK-1', action: 'Send back from the task card.' }],
    running: [
      { code: 'TASK-4', agent: 'Builder', computer: 'Other computer', state: 'working', phase: 'build' },
      { code: 'TASK-5', state: 'queued', phase: 'build' },
      { code: 'TASK-6', state: 'idle' },
    ],
    stuck: [{ causeCode: 'checks-failed', since: 500, repairing: false }, { causeCode: 'merge-check-timeout', since: 600, repairing: true }],
    lastMerges: [{ code: 'TASK-3', at: 900 }],
    computers: [
      { id: 'local-id', online: true, loadPerCorePercent: [50, 25, 12.5], builderSlots: { used: 1, allowed: 2, setting: 2 } },
      { id: 'other-id', online: false, lastSeenAt: 700, loadPerCorePercent: null, builderSlots: { used: null, allowed: null, setting: null } },
    ],
    failures: expect.arrayContaining([{ project: { id: 'project', name: 'Test project' }, summary: 'Merge blocks: checks failed (1 occurrence)' }]),
  })
  expect(overview.running[2]).not.toHaveProperty('phase')
  expect(calls.map(call => call.method)).not.toContain('logs.query')
  send(6, 'tools/call', { name: 'task_capture', arguments: { project: 'project', task: 'TASK-1', image: image.id } })
  expect((await response(6)).result).toEqual({ content: [{ type: 'image', mimeType: 'image/png', data: pngData }] })
  expect(calls).toContainEqual(expect.objectContaining({ method: 'proof.image', args: [task.id, image.id, task.projectId] }))
  expect(listed.map(t => t.name)).toEqual(expect.arrayContaining(['project_settings', 'project_set_setting', 'cycle_close']))
  expect(listed.find(t => t.name === 'project_set_setting')).toMatchObject({
    description: expect.stringContaining('excludedBuildAgents and excludedReviewAgents take a list of computerId:agentId strings'),
    inputSchema: { properties: { value: { type: expect.arrayContaining(['array']), items: { type: 'string' } } } },
  })
  expect(listed.find(t => t.name === 'wait_for')?.description).toContain('wait for merged, done, needs-you, question and digest')
  await client.connect()
  const event = { type: 'task/milestone', code: 'TASK-1', milestone: 'merged', pr: 'https://github.com/a/b/pull/1', summary: 'The menu now shows prices.' }
  peer.send(JSON.stringify({ seq: 2, event }))
  expect(JSON.parse((await response(3)).result.content[0].text)).toEqual([event])
  workError = 'Turn on May work on tasks for this device under Devices in Settings.'
  send(7, 'tools/call', { name: 'work_next' })
  expect((await response(7)).result).toEqual({ isError: true, content: [{ type: 'text', text: workError }] })
  expect(printed).not.toContain(secret)
  lines.close()
})

it('requests a project digest with a default and capped range', async () => {
  await client.pair('123456')
  const before = Date.now()
  await callTool(client, 'digest', {})
  await callTool(client, 'digest', { project: 'project', hours: 2 })
  await callTool(client, 'digest', { hours: 200 })
  const after = Date.now()
  expect(calls.map(call => [call.method, call.args[0]])).toEqual([
    ['reports.digest', null], ['reports.digest', 'project'], ['reports.digest', null],
  ])
  for (const [index, hours] of [24, 2, 168].entries()) {
    const since = Number(calls[index]?.args[1])
    expect(since).toBeGreaterThanOrEqual(before - hours * 3_600_000)
    expect(since).toBeLessThanOrEqual(after - hours * 3_600_000)
  }
})

it('queues only the paired computer’s digest and still queues linked merges', async () => {
  await client.pair('123456')
  await client.connect()
  const local = { type: 'task/milestone', milestone: 'digest', projectId: 'project', at: 2 }
  const merge = { type: 'task/milestone', milestone: 'merged', code: 'TASK-1', at: 1 }
  const waiting = client.wait([], ['digest'], 1000)
  peer.send(JSON.stringify({ seq: 2, event: { type: 'node/event', nodeId: 'linked', event: { ...local, at: 1 } } }))
  peer.send(JSON.stringify({ seq: 3, event: { type: 'node/event', nodeId: 'linked', event: merge } }))
  peer.send(JSON.stringify({ seq: 4, event: local }))
  expect(await waiting).toEqual([local])
  expect(await client.wait([], ['merged'], 1000)).toEqual([merge])
})
