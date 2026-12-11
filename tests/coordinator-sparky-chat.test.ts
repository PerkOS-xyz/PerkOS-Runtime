import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Coordinator } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'
import { createApi, type ApiHost, WORK_PERMISSION } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { sparkyChatId } from '../src/shared/chats'
import { sparkyOf } from '../src/shared/setup'
import type { KnowledgeEvidenceSource } from '../src/shared/knowledge-evidence'
import { FINISH_REVIEW } from '../src/shared/sparky-proposal'
import { sharedData } from './shared-data'

const host: ApiHost = {
  local: false, deviceId: 'paired', device: 'Test coordinator', scope: 'coordinate', buildTasks: true,
  pickFolder: async () => undefined, openExternal: async () => undefined,
}

describe('coordinator Sparky chat', () => {
  let ctx: Context
  let dataDir: string
  let projectId: string
  let sparkyId: string
  let answer: () => string | Promise<string>
  let prompts: string[]

  beforeEach(async () => {
    prompts = []
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-coordinator-sparky-'))
    ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(SparkyDesk, { dataDir })
    ctx.effect(() => ctx.runtimes.add({
      id: 'echo',
      status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        prompts.push(request.bot.instructions)
        yield { type: 'text', delta: await answer() }
      },
    }))
    sparkyId = sparkyOf(ctx.bots.list())!.id
    ctx.bots.update(sparkyId, { runtime: 'echo' })
    projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' }).id
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  function connect(permissions: Partial<ApiHost> = {}) {
    const client = new Coordinator()
    const handlers = createApi(ctx, { ...host, ...permissions }).handlers
    const transport = vi.spyOn(client, 'call').mockImplementation(async (method, args = []) =>
      handlers[method]!(...JSON.parse(JSON.stringify(args))))
    return { transport, call: (name: string, args: Record<string, unknown>) => callTool(client, name, args) }
  }

  function offer(home = false) {
    const actions = ['Write tests', 'Check the result'].map(name => ({
      kind: 'create', name, ...(home ? { project: projectId } : {}),
    }))
    answer = () => 'Here are the changes.\nPROPOSE: ' + JSON.stringify(actions)
  }

  it('keeps local Sparky sources with the proposal through confirmation and hides them from MCP', async () => {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const scope = `project:${projectId}`
    const rule = ctx.knowledge.write(scope, { title: 'Preparation rule', category: 'Rules', body: 'Check the Quasar tray.\n\nRecord its seal.' })
    const lesson = ctx.knowledge.write(scope, { title: 'Tray lesson', category: 'Lessons', body: 'Stow the tray.\n\nRecord its shelf.' })
    const open = ctx.knowledge.write(scope, { title: 'Quasar checklist', body: 'The checklist uses the copper tray.' })
    const privateNote = ctx.knowledge.write(scope, { title: 'Private Quasar marker', body: 'Keep its location private.' })
    ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Another project' })
    ctx.knowledge.write(`project:${other.id}`, { title: 'Other project rule', category: 'Rules', body: 'Check the Quasar bag.' })
    offer()
    const local = createApi(ctx, { local: true, pickFolder: host.pickFolder, openExternal: host.openExternal })
    try {
      const sent = await local.handlers['projects.sparky.send']!(projectId, 'What does the Quasar checklist say? Suggest the next steps.') as { turnId: string }
      await expect.poll(() => ctx.sparkyDesk.history(projectId).at(-1)?.id).toBe(sent.turnId)
      expect(prompts[0]).toContain('Check the Quasar tray.\n\nRecord its seal.')
      expect(prompts[0]).toContain('Stow the tray.\n\nRecord its shelf.')
      expect(prompts[0]).toContain(open.title)
      expect(prompts[0]).not.toContain('Other project rule')
      const read = (id: string, turnId = sent.turnId) => local.handlers['chats.knowledgeEvidence']!(sparkyChatId(id), [turnId])
      expect(read(projectId)).toEqual({ [sent.turnId]: expect.arrayContaining([
        { title: rule.title, kind: 'rule', state: 'available' },
        { title: lesson.title, kind: 'excerpt', state: 'available' },
        { title: open.title, kind: 'match', state: 'available' },
      ]) })
      expect(JSON.stringify(read(projectId))).not.toContain(privateNote.title)
      expect(read(other.id)).toEqual({})
      expect(ctx.projects.board(projectId)).toEqual([])
      expect(ctx.sparkyDesk.history(projectId).at(-1)).toMatchObject({ card: { kind: 'proposal', available: true } })
      expect(ctx.sparkyDesk.history(projectId).at(-1)).not.toHaveProperty('knowledgeReceipt')
      await local.handlers['projects.sparky.decideProposal']!(projectId, sent.turnId, true, 'button')
      expect(ctx.projects.board(projectId).map(task => task.name)).toEqual(expect.arrayContaining(['Write tests', 'Check the result']))
      expect(read(projectId)).toHaveProperty(sent.turnId)
      ctx.knowledge.setPrivacy({ kind: 'note', id: open.id }, 'private')
      expect(read(projectId)).toMatchObject({ [sent.turnId]: expect.arrayContaining([{ kind: 'match', state: 'restricted' }]) })
      expect(JSON.stringify(read(projectId))).not.toContain(open.title)
      const remote = connect()
      answer = () => 'Check the other project rule.'
      const reply = await remote.call('sparky_chat', { project: other.id, message: 'Which procedure applies to Quasar?' })
      expect(reply).toMatchObject({ text: 'Check the other project rule.' })
      expect(reply).not.toHaveProperty('knowledgeReceipt')
      const remoteId = ctx.sparkyDesk.history(other.id).at(-1)?.id
      expect(typeof remoteId).toBe('string')
      expect(read(other.id, remoteId)).toEqual({})
    } finally {
      local.dispose()
    }
  })

  it('shows the Knowledge behind a Home proposal only within the selected project and current privacy', async () => {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const project = ctx.projects.project(projectId)!
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other project' })
    const lesson = ctx.knowledge.write(`project:${projectId}`, {
      title: 'Coffee shop lesson', category: 'Lessons', body: 'Rotate the Quasar tray.\n\nCheck the copper seal.',
    })
    const otherLesson = ctx.knowledge.write(`project:${other.id}`, {
      title: 'Unselected lesson', category: 'Lessons', body: 'Check the separate stockroom tray.',
    })
    const global = ctx.knowledge.write('global', { title: 'Global Quasar checklist', body: 'Count the Quasar trays first.' })
    const extra = ctx.knowledge.write(`project:${projectId}`, {
      title: 'Project-only rule', category: 'Rules', body: 'Call the lead before moving the Quasar cabinet.',
    })
    const local = createApi(ctx, { local: true, pickFolder: host.pickFolder, openExternal: host.openExternal })
    try {
      offer(true)
      const { turnId } = await local.handlers['home.send']!(`Review the Quasar checklist for ${project.name} and suggest a task.`) as { turnId: string }
      await expect.poll(() => ctx.chats.history(sparkyId).at(-1)?.id).toBe(turnId)
      expect(prompts[0]).toContain('Rotate the Quasar tray.')
      expect(prompts[0]).toContain('Check the copper seal.')
      expect(prompts[0]).toContain('Check the separate stockroom tray.')
      expect(prompts[0]).toContain(global.title)
      expect(prompts[0]).not.toContain(extra.title)
      const read = (id = turnId) => local.handlers['chats.knowledgeEvidence']!(sparkyId, [id]) as Record<string, KnowledgeEvidenceSource[]>
      expect(read()[turnId]).toHaveLength(3)
      expect(read()).toEqual({ [turnId]: expect.arrayContaining([
        { title: lesson.title, kind: 'excerpt', state: 'available' },
        { kind: 'excerpt', state: 'restricted' },
        { title: global.title, kind: 'match', state: 'available' },
      ]) })
      expect(JSON.stringify(read())).not.toMatch(/Unselected lesson|Project-only rule/)
      expect(ctx.chats.history(sparkyId).at(-1)).toMatchObject({ card: { kind: 'proposal', available: true } })
      expect(ctx.chats.history(sparkyId).at(-1)).not.toHaveProperty('knowledgeReceipt')
      expect(ctx.projects.board(projectId)).toEqual([])
      await local.handlers['home.decideProposal']!(turnId, true, 'button')
      expect(ctx.projects.board(projectId).map(task => task.name)).toEqual(expect.arrayContaining(['Write tests', 'Check the result']))
      ctx.knowledge.setPrivacy({ kind: 'note', id: lesson.id }, 'private')
      expect(JSON.stringify(read())).not.toContain(lesson.title)
      expect(read()).toEqual({ [turnId]: expect.arrayContaining([
        { title: global.title, kind: 'match', state: 'available' },
        { kind: 'excerpt', state: 'restricted' },
        { kind: 'excerpt', state: 'restricted' },
      ]) })
      expect(JSON.stringify(read())).not.toContain(otherLesson.title)
      expect(local.handlers['chats.knowledgeEvidence']!(sparkyChatId(projectId), [turnId])).toEqual({})

      await local.handlers['chats.clear']!(sparkyId)
      answer = () => 'Use the global checklist.'
      const generic = await local.handlers['home.send']!('What general lessons help with Quasar trays?') as { turnId: string }
      await expect.poll(() => ctx.chats.history(sparkyId).at(-1)?.id).toBe(generic.turnId)
      expect(prompts.at(-1)).toContain('Check the separate stockroom tray.')
      const genericSources = read(generic.turnId)[generic.turnId]
      expect(genericSources?.filter(source => source.title !== undefined)).toEqual([
        { title: global.title, kind: 'match', state: 'available' },
      ])
    } finally {
      local.dispose()
    }
  })

  it.each(['admin', 'project'])('returns the %s reply and applies the proposal once', async target => {
    const home = target === 'admin'
    const args = home ? {} : { project: projectId }
    const chatId = home ? sparkyId : sparkyChatId(projectId)
    const { call, transport } = connect()
    offer(home)
    const reply = await call('sparky_chat', { ...args, message: 'Add two tasks.' }) as {
      text: string; proposal: { id: string; actions: string[]; needsConfirmation: boolean }
    }
    expect(transport).toHaveBeenCalledWith('sparky.chat', [args.project, 'Add two tasks.', 120], 125000)
    expect(reply.text).toContain(home ? 'Create Write tests' : 'Here are the changes.')
    expect(reply.proposal).toMatchObject({
      needsConfirmation: true,
      actions: [expect.stringContaining('Write tests'), expect.stringContaining('Check the result')],
    })
    expect(reply.proposal.actions.every(action => !action.includes('\n'))).toBe(true)
    expect(ctx.chats.history(chatId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: '[Sent from the coordinator]\nAdd two tasks.' }),
      expect.objectContaining({ id: reply.proposal.id, content: reply.text }),
    ]))
    expect(ctx.projects.board(projectId)).toHaveLength(0)
    const decision = { ...args, proposal: reply.proposal.id, choice: 'do' }
    await call('sparky_confirm', decision)
    expect(ctx.projects.board(projectId).map(task => task.name)).toEqual(expect.arrayContaining(['Write tests', 'Check the result']))
    await expect(call('sparky_confirm', decision)).rejects.toThrow('no longer available')
  })

  it('answers a named wait from the board when the model replies with generic builder availability', async () => {
    const parent = ctx.projects.createTask({ projectId, name: 'Approve the media brief' })
    const task = ctx.projects.createTask({ projectId, name: 'Render the clip', parents: [parent.id] })
    answer = () => 'BUILDERS:'
    const { call } = connect()

    for (const message of [`Why is task ${task.code} waiting?`, `¿Por qué espera ${task.code}?`]) {
      const response = await call('sparky_chat', { project: projectId, message }) as { text: string; proposal?: unknown }
      expect(response.text).toContain(`${task.code} Render the clip`)
      expect(response.text).toContain(`Waits for ${parent.code} Approve the media brief (Backlog)`)
      expect(response.text).not.toContain('slots in use')
      expect(response.proposal).toBeUndefined()
    }
  })

  it('offers just the requested start card even if the model does not emit a valid proposal', async () => {
    const self = ctx.nodes.self()
    const task = ctx.projects.createTask({ projectId, name: 'Render the clip', ownerNode: self.id })
    const other = ctx.projects.createTask({ projectId, name: 'Another clip', ownerNode: self.id })
    const { call, transport } = connect()
    const replies = [
      JSON.stringify({ kind: 'start', task: task.code }),
      'PROPOSE: ' + JSON.stringify([{ kind: 'start', task: other.code }]),
    ]
    for (const [index, message] of [`Start task ${task.code} now.`, `Inicia la tarea ${task.code}.`].entries()) {
      answer = () => replies[index]!
      const response = await call('sparky_chat', { project: projectId, message }) as { proposal: { actions: string[]; needsConfirmation: boolean } }
      expect(response.proposal).toMatchObject({ actions: [`Start ${task.code} Render the clip`], needsConfirmation: true })
    }
    expect(transport.mock.calls.every(([method]) => method === 'sparky.chat')).toBe(true)
    expect(ctx.projects.task(task.id)?.status).toBe('Backlog')
    expect(ctx.projects.task(other.id)?.status).toBe('Backlog')
  })

  it('stops waiting at the requested limit and leaves the turn to finish in chat', async () => {
    let finish!: (text: string) => void
    const reply = new Promise<string>(resolve => { finish = resolve })
    answer = () => reply
    const { call, transport } = connect()
    try {
      await expect(call('sparky_chat', { message: 'Wait.', wait_seconds: 601 })).rejects.toThrow('wait_seconds')
      expect(transport).not.toHaveBeenCalled()
      await expect(call('sparky_chat', { message: 'Wait.', wait_seconds: 1 })).resolves.toMatchObject({ timedOut: true })
      expect(transport).toHaveBeenCalledWith('sparky.chat', [undefined, 'Wait.', 1], 6000)
    } finally {
      finish('Finished.')
    }
    await vi.waitFor(() => expect(ctx.chats.history(sparkyId).at(-1)?.content).toBe('Finished.'))
  })

  it.each([{ buildTasks: false }, { scope: 'view' }, { scope: 'act' }, { peer: 'linked' }] as const)(
    'requires a coordinator device with May work on tasks (%j)', async permissions => {
      const { call } = connect(permissions)
      await expect(call('sparky_chat', { message: 'Hello.' })).rejects.toThrow(WORK_PERMISSION)
      await expect(call('sparky_confirm', { proposal: 'card', choice: 'do' })).rejects.toThrow(WORK_PERMISSION)
      expect(ctx.chats.history(sparkyId)).toEqual([])
    },
  )

  it('cancels an ordinary proposal through the chat', async () => {
    const { call } = connect()
    offer(true)
    const { proposal } = await call('sparky_chat', { message: 'Add two tasks.' }) as { proposal: { id: string } }
    await call('sparky_confirm', { proposal: proposal.id, choice: 'cancel' })
    expect(ctx.chats.history(sparkyId).at(-1)?.content).toBe('Cancelled')
    expect(ctx.projects.board(projectId)).toHaveLength(0)
  })

  it('leaves a review setting proposed through Sparky chat for the window to confirm', async () => {
    const { call } = connect()
    ctx.projects.setReview(projectId, 'person')
    answer = () => 'I can change who reviews.\nPROPOSE: [{"kind":"setting","field":"review","value":"reviewer"}]'
    const { proposal } = await call('sparky_chat', { project: projectId, message: 'Use a reviewer.' }) as { proposal: { id: string } }
    await expect(call('sparky_confirm', { project: projectId, proposal: proposal.id, choice: 'do' })).rejects.toThrow('in the window')
    expect(ctx.projects.project(projectId)?.review).toBe('person')
    const window = createApi(ctx, { ...host, local: true }).handlers
    await window['projects.sparky.decideProposal']!(projectId, proposal.id, true, 'button')
    expect(ctx.projects.project(projectId)?.review).toBe('reviewer')
  })

  it('applies a proposed check timeout after changes to other limits but refuses a stale value', async () => {
    const { call } = connect()
    const window = createApi(ctx, { ...host, local: true }).handlers
    ctx.projects.setMergePolicy(projectId, ['first/**'], 700, 80_000, 12)
    answer = () => 'I can change the timeout.\nPROPOSE: [{"kind":"setting","field":"checkMinutes","value":20}]'
    const propose = async () => (await call('sparky_chat', { project: projectId, message: 'Use a 20-minute check timeout.' }) as { proposal: { id: string } }).proposal

    const independent = await propose()
    ctx.projects.setMergePolicy(projectId, ['second/**'], 900, 100_000, 12)
    await window['projects.sparky.decideProposal']!(projectId, independent.id, true, 'button')
    expect(ctx.projects.project(projectId)).toMatchObject({
      mergeSensitivePaths: ['second/**'], mergeMaxLines: 900, mergeMaxDiff: 100_000, checkMinutes: 20,
    })

    ctx.projects.setMergePolicy(projectId, ['second/**'], 900, 100_000, 12)
    const stale = await propose()
    ctx.projects.setMergePolicy(projectId, ['second/**'], 900, 100_000, 18)
    await window['projects.sparky.decideProposal']!(projectId, stale.id, true, 'button')
    expect(ctx.projects.project(projectId)?.checkMinutes).toBe(18)
    expect(ctx.chats.history(sparkyChatId(projectId)).at(-1)?.content).toContain('The board or assignment changed.')
  })

  it.each([FINISH_REVIEW, 'tasks.approve', 'tasks.mergeDecision', 'routines.remove', 'tasks.delete'])(
    'refuses the entire proposal containing %s and leaves it at the window', async method => {
      const { call } = connect()
      offer()
      const { proposal } = await call('sparky_chat', { project: projectId, message: 'Add two tasks.' }) as { proposal: { id: string } }
      // Seed a checked card because the model parser already rejects approval and merge verbs.
      const file = join(dataDir, 'sparky-proposals.json')
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      stored[projectId].checked[1].call[0] = method
      writeFileSync(file, JSON.stringify(stored))
      for (const choice of ['do', 'cancel']) {
        await expect(call('sparky_confirm', { project: projectId, proposal: proposal.id, choice })).rejects.toThrow('in the window')
      }
      expect(ctx.projects.board(projectId)).toHaveLength(0)
      expect(ctx.sparkyDesk.history(projectId).find(message => message.id === proposal.id)?.card).toMatchObject({ available: true })
    },
  )
})
