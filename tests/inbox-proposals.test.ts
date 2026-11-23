import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { readJson, writeJson } from '../src/main/core/store'
import { linkCall } from '../src/main/link-permission'
import { sparkyChatId } from '../src/shared/chats'
import { buildApi } from '../src/shared/client'
import { LINK_ACTIONS, type ChatMessage, type InboxProposal, type LinkPermission } from '../src/shared/contract'
import { AT_THE_WINDOW } from '../src/shared/initiator'

vi.mock('../src/main/core/store', { spy: true })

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
