import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import { BOARD_POLL_MS, BoardStore } from '../src/renderer/src/work/activity-store'
import { BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../src/shared/board-events'
import type { Task } from '../src/shared/contract'

const task = (projectId: string, id: string, name = id): Task => ({
  id, projectId, name, code: 'TASK-1', status: 'Backlog', priority: 'Medium',
  prompt: '', createdAt: 1, updatedAt: 1,
})
const snapshot = (projectId: string, revision: number, tasks: Task[], epoch = 'current'): BoardSnapshot => ({
  type: 'tasks', version: BOARD_VERSION, projectId, revision, tasks, epoch,
})
const change = (projectId: string, revision: number, name: string, epoch = 'current'): BoardDelta => ({
  type: 'tasks/delta', version: BOARD_VERSION, projectId, revision, epoch,
  added: [], removed: [], changed: [{ id: 'a', fields: { name }, unset: [] }],
})
function deferredSnapshot() {
  let resolve!: (board: BoardSnapshot) => void
  const promise = new Promise<BoardSnapshot>(done => { resolve = done })
  return { promise, resolve }
}

it('shares the first on-demand load across readers and the project list', async () => {
  const pending = deferredSnapshot()
  const read = vi.fn(() => pending.promise)
  const store = new BoardStore(read)
  const first = store.ensure('project', 'peer')
  const second = store.ensure('project', 'peer')
  store.setLinkedProjects(new Map([['peer', { online: true, projects: [] }]]))
  store.setLinkedProjects(new Map([['peer', { online: true, projects: ['project'] }]]))
  const board = snapshot('project', 1, [task('project', 'a')])
  pending.resolve(board)
  expect(await first).toBe(board)
  expect(await second).toBe(board)
  expect(await store.ensure('project', 'peer')).toBe(board)
  expect(read).toHaveBeenCalledExactlyOnceWith('project', 'peer')
})

it('loads unopened local and linked boards once and applies 200 changes without another read', async () => {
  const read = vi.fn(async (id: string, nodeId?: string) =>
    snapshot(id, 1, [task(id, 'a', nodeId), task(id, 'b')]))
  const store = new BoardStore(read)
  const linked = new Map([['peer', { online: true, projects: ['same', 'remote'] }]])
  store.setLocalProjects(['same', 'local'])
  store.setLinkedProjects(linked)
  await vi.waitFor(() => expect(store.get('same')?.revision).toBe(1))

  const other = store.get('local')
  const remote = store.get('same', 'peer')
  const unchanged = store.get('same')?.tasks[1]
  const listener = vi.fn()
  const otherListener = vi.fn()
  const changedCard = vi.fn()
  const unchangedCard = vi.fn()
  store.subscribeTask('same', 'a', changedCard)
  store.subscribeTask('same', 'b', unchangedCard)
  store.subscribe('same', listener)
  store.subscribe('same', otherListener, 'peer')
  for (let revision = 2; revision <= 201; revision++) store.handle(change('same', revision, 'Edit ' + revision))
  store.setLocalProjects(['local', 'same'])
  store.setLinkedProjects(linked)
  expect(store.get('same')?.tasks[0]?.name).toBe('Edit 201')
  expect(store.get('same')?.tasks[1]).toBe(unchanged)
  expect(store.getTask('same', 'b')).toBe(unchanged)
  expect(store.get('local')).toBe(other)
  expect(store.get('same', 'peer')).toBe(remote)
  expect(store.get('remote', 'peer')?.revision).toBe(1)
  expect(listener).toHaveBeenCalledTimes(200)
  expect(changedCard).toHaveBeenCalledTimes(200)
  expect(unchangedCard).not.toHaveBeenCalled()
  expect(otherListener).not.toHaveBeenCalled()
  expect(read.mock.calls).toEqual([['same', undefined], ['local', undefined], ['same', 'peer'], ['remote', 'peer']])
})

it('shares one recovery read for a gap, replays a racing delta, and keeps the other boards', async () => {
  const read = vi.fn(async (id: string, nodeId?: string) => snapshot(id, 1, [task(id, 'a', nodeId)]))
  const store = new BoardStore(read)
  store.setLocalProjects(['project', 'other'])
  store.setLinkedProjects(new Map([['peer', { online: true, projects: ['project'] }]]))
  await vi.waitFor(() => expect(store.get('project', 'peer')?.revision).toBe(1))
  const local = store.get('project')

  // A coalesced delta applies when its declared base is the cached revision.
  store.handle({ type: 'node/event', nodeId: 'peer', event: { ...change('project', 3, 'Coalesced'), baseRevision: 1 } })
  expect(store.get('project', 'peer')?.tasks[0]?.name).toBe('Coalesced')
  expect(read).toHaveBeenCalledTimes(3)

  const recovery = deferredSnapshot()
  read.mockReturnValueOnce(recovery.promise)
  store.handle({ type: 'node/event', nodeId: 'peer', event: change('project', 5, 'Gap') })
  store.handle({ type: 'node/event', nodeId: 'peer', event: change('project', 6, 'Raced the read') })
  expect(read).toHaveBeenCalledTimes(4)
  expect(read).toHaveBeenLastCalledWith('project', 'peer')
  recovery.resolve(snapshot('project', 5, [task('project', 'a', 'Recovered')]))
  await vi.waitFor(() => expect(store.get('project', 'peer')?.revision).toBe(6))
  store.handle({ type: 'node/event', nodeId: 'peer', event: change('project', 5, 'Duplicate') })
  expect(store.get('project', 'peer')?.tasks[0]?.name).toBe('Raced the read')
  expect(store.get('project')).toBe(local)
  expect(read).toHaveBeenCalledTimes(4)
})

it('keeps scoped full frames on the delta path and ignores an in-flight reply after sharing changes', async () => {
  const read = vi.fn(async (id: string, _nodeId?: string) => snapshot(id, 1, [task(id, 'a'), task(id, 'b')]))
  const store = new BoardStore(read)
  const linked = (online: boolean) => new Map([['peer', { online, projects: ['project'] }]])
  store.setLinkedProjects(linked(false))
  expect(read).not.toHaveBeenCalled()
  store.setLinkedProjects(linked(true))
  await vi.waitFor(() => expect(store.get('project', 'peer')?.revision).toBe(1))
  const stable = store.get('project', 'peer')?.tasks[1]
  const send = (event: BoardSnapshot | BoardDelta) => store.handle({ type: 'node/event', nodeId: 'peer', event })
  send(snapshot('project', 4, [task('project', 'a', 'Changed'), task('project', 'b')]))
  expect(store.get('project', 'peer')?.tasks[0]?.name).toBe('Changed')
  expect(store.get('project', 'peer')?.tasks[1]).toBe(stable)
  store.setLinkedProjects(linked(false))
  store.setLinkedProjects(linked(true))
  expect(read).toHaveBeenCalledOnce()

  const recovery = deferredSnapshot()
  read.mockReturnValueOnce(recovery.promise)
  send(change('project', 8, 'Gap'))
  store.handle({ type: 'node/reset', nodeId: 'peer', sharingChanged: true })
  recovery.resolve(snapshot('project', 8, [task('project', 'a', 'Private')]))
  await recovery.promise
  expect(store.get('project', 'peer')).toBeUndefined()
  store.setLinkedProjects(linked(true))
  await vi.waitFor(() => expect(store.get('project', 'peer')?.revision).toBe(1))
  expect(read).toHaveBeenCalledTimes(3)
})

it('keeps recurring desktop renderer reads at least ten seconds apart outside active steps', () => {
  const directory = fileURLToPath(new URL('../src/renderer/src/', import.meta.url))
  const fastSteps = new Set([
    'chat/useDictation.ts:300',
    'nodes/JoinComputer.tsx:APPROVAL_POLL_MS',
    'settings/SpeechSetting.tsx:downloading ? 400 : BOARD_POLL_MS',
  ])
  const shortReads: string[] = []
  const visit = (node: ts.Node, check: (node: ts.Node) => void): void => {
    check(node)
    node.forEachChild(child => visit(child, check))
  }
  expect(BOARD_POLL_MS).toBe(10_000)
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    const file = relative(directory, path).replaceAll('\\', '/')
    // The browser's pairing gate and socket reconnection are outside the desktop preload path.
    if (file === 'remote/RemoteGate.tsx' || file === 'remote/client.ts') continue
    const source = ts.createSourceFile(file, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
    const delays = new Map([['BOARD_POLL_MS', BOARD_POLL_MS]])
    visit(source, node => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isNumericLiteral(node.initializer)) {
        delays.set(node.name.getText(source), Number(node.initializer.text))
      }
    })
    visit(source, node => {
      if (!ts.isCallExpression(node)) return
      const method = node.expression.getText(source).replace(/^window\./, '')
      if (method !== 'setInterval' && method !== 'setTimeout') return
      const [callback, delay] = node.arguments
      if (!callback || !delay) return
      const call = callback.getText(source)
      const argument = delay.getText(source)
      const clockOnly = call === '() => setNow(Date.now())' ||
        (file === 'work/useCrossProjectViews.ts' && call === '() => setReads(current => ({ ...current, now: Date.now() }))')
      if (clockOnly || fastSteps.has(file + ':' + argument)) return
      if (file === 'work/SparkyPanel.tsx' && call === 'check' && argument === 'delay') {
        expect(delays.get('PROPOSAL_READ_GAP_MS')).toBeGreaterThanOrEqual(10_000)
        return
      }
      if (method === 'setTimeout') {
        // A callback scheduling itself is a poll. Event-driven coalescing has separate fake-timer tests.
        const functionName = call.match(/^(?:\(\) => (?:void )?)?(\w+)(?:\(\))?$/)?.[1]
        if (functionName === undefined) return
        let parent: ts.Node | undefined = node.parent
        while (parent && !((ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent))
          && parent.name?.getText(source) === functionName)) parent = parent.parent
        if (!parent) return
      }
      const ms = ts.isNumericLiteral(delay) ? Number(delay.text) : delays.get(argument)
      if (ms === undefined || ms < 10_000) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart())
        shortReads.push(`${file}:${line + 1} (${argument})`)
      }
    })
  }
  expect(shortReads).toEqual([])
})
