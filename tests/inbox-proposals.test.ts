import { BoardStore } from '../src/renderer/src/work/activity-store'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { Chats } from '../src/main/core/chats'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { readJson, writeJson } from '../src/main/core/store'
import { linkCall } from '../src/main/link-permission'
import { createInboxActionHandler } from '../src/renderer/src/inbox/inboxActions'
import { sparkyChatId } from '../src/shared/chats'
import { buildApi } from '../src/shared/client'
import { LINK_ACTIONS, type ChatMessage, type InboxProposal, type LinkPermission } from '../src/shared/contract'
import { AT_THE_WINDOW } from '../src/shared/initiator'

vi.mock('../src/main/core/store', { spy: true })
afterEach(() => {
  vi.mocked(readJson).mockReset()
  vi.mocked(writeJson).mockReset()
})

const label = 'Sparky proposal pending' as const
const projectChat = sparkyChatId('project')
const card = { kind: 'proposal' as const, intro: 'Private plan', rows: [], available: true }
const home = { proposalId: 'home-plan', chatId: 'sparky', botId: 'sparky', at: 10, label }
const project = { proposalId: 'project-plan', chatId: projectChat, botId: 'sparky', projectId: 'project', at: 20, label }

function fixture() {
  const proposal = (id: string, at: number): ChatMessage => ({
    role: 'assistant', id, at, content: 'Private proposal text', card: { ...card, rows: [] },
  })
  const conversations: Record<string, ChatMessage[]> = {
    sparky: [
      proposal('old-home', 1),
      { ...proposal('home-plan', 10), card: { ...card, rows: [], replaces: ['old-home'] } },
      proposal('cancelled-home', 11),
      { role: 'assistant', id: 'result-cancelled-home', at: 12, content: 'Cancelled' },
      proposal('private-home', 13),
    ],
    [projectChat]: [proposal('old-project', 2), proposal('project-plan', 20)],
    [sparkyChatId('private')]: [proposal('private-plan', 30)],
  }
  const pending = (id: string) => ({ id, actions: [], checked: [] })
  vi.mocked(writeJson).mockImplementation(() => {})
  vi.mocked(readJson).mockImplementation((path, fallback) => path === 'proposals' ? {
    'home:sparky:old-home': pending('old-home'),
    'home:sparky:home-plan': pending('home-plan'),
    'home:sparky:cancelled-home': pending('cancelled-home'),
    'home:sparky:private-home': { ...pending('private-home'), targets: [{ projectId: 'private' }] },
    project: pending('project-plan'),
    private: pending('private-plan'),
  } : fallback)
  const projects = {
    list: () => [{ id: 'project' }, { id: 'private' }],
    isLocalOnly: (id: string) => id === 'private',
  }
  const ctx = {
    bots: { list: () => [{ id: 'sparky', name: 'Sparky' }] },
    chats: { history: (id: string) => conversations[id] ?? [] },
    projects,
    get: (name: string) => name === 'projects' ? projects : undefined,
  }
  // Supply the stored transcripts and plans while exercising real availability checks.
  const desk = Object.create(SparkyDesk.prototype, {
    ctx: { value: ctx },
    proposalsFile: { value: 'proposals' },
  }) as SparkyDesk
  const core = { ...ctx, sparkyDesk: desk } as unknown as Context
  const handlers = (host: Partial<ApiHost>) => createApi(core, {
    local: false, pickFolder: async () => undefined, openExternal: async () => {}, ...host,
  }).handlers
  return { core, handlers }
}

const all: LinkPermission = {
  agents: 'all', projects: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0,
}
const scoped: LinkPermission = { ...all, agents: ['sparky'], projects: ['project'] }
const linked = { peer: 'other-computer', asking: AT_THE_WINDOW }

it('reads active Home and project proposals with previews on the origin desktop', async () => {
  const { handlers } = fixture()
  const own = handlers({ local: true })
  const api = buildApi(async <T>(method: string, ...args: unknown[]) => own[method]!(...args) as T, () => () => {})
  const rows = await api.inbox.proposals()
  expect(rows.map(row => row.proposalId)).toEqual(['home-plan', 'private-home', 'project-plan', 'private-plan'])
  expect(rows[0]).toEqual({ ...home, card: { ...card, replaces: ['old-home'] } })
  expect(rows[2]).toEqual({ ...project, card })
})

it('cancels an older Home Inbox proposal after restart and preserves unrelated proposals', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-inbox-proposals-'))
  const proposalsFile = join(dataDir, 'sparky-proposals.json')
  const pending = (id: string) => ({ id, actions: [], checked: [] })
  const message = (id: string, at: number): ChatMessage => ({ id, at, role: 'assistant', content: card.intro, card })
  const localId = 'local'
  let running: Context | undefined

  async function openInbox() {
    await running?.fiber.dispose()
    const ctx = new Context()
    running = ctx
    ctx.provide('bots', { list: () => [{ id: 'sparky', name: 'Sparky', runtime: 'test' }] })
    ctx.provide('projects', { list: () => [{ id: 'project' }], board: () => [] })
    ctx.provide('runtimes', { known: () => [] })
    ctx.provide('nodes', { self: () => ({ id: localId }) })
    ctx.provide('live', { list: () => [] })
    new Chats(ctx, { dataDir })
    new SparkyDesk(ctx, { dataDir })
    const { handlers, dispose } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
    ctx.effect(() => dispose)
    const api = buildApi(async <T>(method: string, ...args: unknown[]) => handlers[method]!(...args) as T, () => () => {})
    const handle = createInboxActionHandler({ api, boards: new BoardStore(api.tasks.snapshot), refresh: () => {}, atWindow: () => true })
    const cancel = (row: InboxProposal) => handle(row, {
      id: 'cancel', label: 'Cancel', decision: {
        kind: 'proposal', nodeId: localId, chatId: row.chatId, proposalId: row.proposalId, accept: false,
      },
    }, {})
    return { api, cancel }
  }

  try {
    const unrelated = pending(project.proposalId)
    writeJson(proposalsFile, { 'home:sparky:older': pending('older'), 'home:sparky:newer': pending('newer'), project: unrelated })
    writeJson(join(dataDir, 'chats', 'sparky.json'), [message('older', 1), message('newer', 2)])
    writeJson(join(dataDir, 'chats', projectChat + '.json'), [message(project.proposalId, project.at)])

    const first = await openInbox()
    const initial = await first.api.inbox.proposals()
    expect(initial.map(row => row.proposalId)).toEqual(['older', 'newer', project.proposalId])
    await first.cancel(initial[1]!)

    const reopened = await openInbox()
    expect((await reopened.api.chats.history('sparky')).at(-1)).toMatchObject({ id: 'result-newer', content: 'Cancelled' })
    const remaining = await reopened.api.inbox.proposals()
    expect(remaining.map(row => row.proposalId)).toEqual(['older', project.proposalId])
    await reopened.cancel(remaining[0]!)

    const restarted = await openInbox()
    expect((await restarted.api.inbox.proposals()).map(row => row.proposalId)).toEqual([project.proposalId])
    const history = await restarted.api.chats.history('sparky')
    expect(history.slice(-2).map(({ id, content }) => ({ id, content }))).toEqual([
      { id: 'result-newer', content: 'Cancelled' }, { id: 'result-older', content: 'Cancelled' },
    ])
    expect(readJson(proposalsFile, {})).toEqual({ project: unrelated })
  } finally {
    await running?.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('returns permitted metadata to linked desktop windows, even with a full grant', () => {
  const { core, handlers } = fixture()
  const peer = handlers(linked)
  const rows = peer['inbox.proposals']!()
  expect(rows).toEqual([home, project])
  expect(linkCall(core, all, 'inbox.proposals', []).filter!(rows)).toEqual([home, project])
  expect(linkCall(core, scoped, 'inbox.proposals', []).filter!(rows)).toEqual([project])
  expect(linkCall(core, { ...scoped, projects: [] }, 'inbox.proposals', []).filter!(rows)).toEqual([])
  expect(linkCall(core, { ...scoped, agents: [] }, 'inbox.proposals', []).filter!(rows)).toEqual([])
  const withPreview: InboxProposal = { ...project, card }
  expect(linkCall(core, all, 'inbox.proposals', []).filter!([withPreview])).toEqual([project])
  expect(() => peer['home.decideProposal']!('home-plan', true, 'button')).toThrow(/window/)
  expect(() => peer['projects.sparky.decideProposal']!('project', 'project-plan', true, 'button')).toThrow(/window/)
})

it('denies calls without live read permission or a desktop caller', () => {
  const { core, handlers } = fixture()
  for (const permission of [{ ...all, may: [] }, { ...all, endedAt: 2 }, { ...all, until: 2 }]) {
    expect(linkCall(core, permission, 'inbox.proposals', [])).toMatchObject({ action: LINK_ACTIONS[0], allowed: false })
  }
  for (const host of [
    {}, { peer: 'other-computer' },
    { ...linked, asking: { for: { kind: 'person', device: 'phone' }, scope: 'act' } },
  ] satisfies Partial<ApiHost>[]) {
    expect(() => handlers(host)['inbox.proposals']!()).toThrow(/browser or a phone/)
  }
})
