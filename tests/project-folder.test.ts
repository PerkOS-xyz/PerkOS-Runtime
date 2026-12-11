import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, realpathSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEvent, Task } from '../src/shared/contract'
import { reviewDeliveryRevision } from '../src/shared/review'
import { SEND_BACK_REVIEW_ANCHOR } from '../src/shared/review-feedback'
import { PLAIN_FOLDER_ELSEWHERE } from '../src/shared/routing'
import { createApi } from '../src/main/api'
import { runAgentAccess } from '../src/main/core/agent-access'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat, projectChatId } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { sharedData, testCheckout } from './shared-data'
import type { BotRuntime, RuntimeChatRequest, RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { Work } from '../src/main/core/work'
import { Desks } from '../src/main/plugins/desks'
import * as router from '../src/main/plugins/router'
import { CLAUDE_ASK_TOOLS, CLAUDE_CODE, CODEX, type ReadState, unwrapShell } from '../src/main/plugins/runtime-subscriptions/vendors'

let dataDir: string
let repo: string
let ctx: Context
const requests: RuntimeChatRequest[] = []

/** A runtime with its own coding agent, as Claude Code is: it reports a tool, then answers. */
const coder: BotRuntime = {
  id: 'coder',
  worksInFolders: true,
  status: async () => ({ id: 'coder', label: 'Coder', where: 'In the test', local: false, subscription: true, state: 'ready', detail: 'Ready.', models: ['c-1'], defaultModel: 'c-1', actions: [] }),
  async *chat(request): AsyncGenerator<RuntimeChunk> {
    requests.push(request)
    if (request.workspace !== undefined) {
      yield { type: 'tool', tool: { id: 't1', name: 'bash', title: '$ npm test', state: 'running' } }
      yield { type: 'tool', tool: { id: 't1', name: 'bash', title: '$ npm test', state: 'done', output: '12 passed' } }
    }
    yield { type: 'text', delta: request.workspace === undefined ? 'Just talking.' : 'Changed the menu page; the tests pass.' }
  },
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-folder-'))
  repo = join(dataDir, 'cafe-site')
  mkdirSync(repo)
  requests.length = 0
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { builderSpacingMs: 0, dataDir })
  await ctx.plugin(ProjectChat)
  ctx.effect(() => ctx.runtimes.add(coder))
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('a project in a folder', () => {
  it('keeps the folder and the reach, and refuses a folder that does not exist', () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    expect(() => ctx.projects.setFolder(project.id, join(dataDir, 'missing'))).toThrow('That folder does not exist.')
    expect(() => ctx.projects.setFolder(project.id, 'relative/path')).toThrow('That folder does not exist.')
    expect(ctx.projects.setFolder(project.id, repo)).toMatchObject({ folder: repo })
    expect(ctx.projects.setAccess(project.id, 'full').access).toBe('full')
    expect(ctx.projects.setAccess(project.id, 'ask').access).toBeUndefined()
    expect(ctx.projects.setFolder(project.id, undefined).folder).toBeUndefined()
  })

  it('has an agent\'s chat in the project work in its folder, with the tools it used kept on the answer', async () => {
    const coderBot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const events: CoreEvent[] = []
    ctx.on('turn/event', event => {
      events.push(event)
    })

    ctx.projectChat.send(project.id, 'Hi', coderBot.id)
    await until(() => events.some(event => event.type === 'turn/done'))
    expect(requests.at(-1)?.workspace).toBeUndefined()

    ctx.projects.setFolder(project.id, repo)
    events.length = 0
    ctx.projectChat.send(project.id, 'Add a menu page.', coderBot.id)
    await until(() => events.some(event => event.type === 'turn/done'))
    expect(requests.at(-1)?.workspace).toEqual({ folder: repo, access: 'ask', live: true, github: { identity: undefined, record: expect.any(Function) } })
    expect(events.filter(event => event.type === 'turn/tool')).toHaveLength(2)
    const answer = ctx.chats.history(projectChatId(project.id, coderBot.id)).at(-1)
    expect(answer?.tools).toEqual([{ id: 't1', name: 'bash', title: '$ npm test', state: 'done', output: '12 passed' }])
    expect(answer?.source).toContain('cafe-site')
  })

  it('records and reuses a chat pin, ignores another folder, and deletes it on clear and folder changes', async () => {
    const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Pin test' })
    ctx.projects.setFolder(project.id, repo)
    const chatId = projectChatId(project.id, bot.id)
    const send = async () => {
      const count = requests.length
      ctx.projectChat.send(project.id, 'hi', bot.id)
      await until(() => requests.length > count && ctx.chats.history(chatId).at(-1)?.role === 'assistant')
    }
    await send()
    const pin = { repo: 'acme/project', branch: 'work', commonDir: '/host/.git', base: 'origin/main', folder: realpathSync.native(repo), origin: 'https://github.com/acme/project.git' }
    requests.at(-1)!.workspace!.github!.record(pin)
    await send()
    expect(requests.at(-1)!.workspace!.github!.identity).toEqual(pin)
    requests.at(-1)!.workspace!.github!.record({ ...pin, folder: '/another/folder' })
    await send()
    expect(requests.at(-1)!.workspace!.github!.identity).toBeUndefined()
    requests.at(-1)!.workspace!.github!.record(pin)
    await ctx.chats.setFolder(chatId, repo)
    await send()
    expect(requests.at(-1)!.workspace!.github!.identity).toBeUndefined()
    requests.at(-1)!.workspace!.github!.record(pin)
    ctx.projectChat.clear(project.id, bot.id)
    expect(existsSync(join(dataDir, 'chats', `${chatId}.github.json`))).toBe(false)
    await send()
    expect(requests.at(-1)!.workspace!.github!.identity).toBeUndefined()
  })

  it('deletes project chat pins when its folder changes', () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Pins' })
    const files = [`project-${project.id}.github.json`, `project-${project.id}-bot.github.json`, 'project-other.github.json']
    mkdirSync(join(dataDir, 'chats'), { recursive: true })
    for (const file of files) writeFileSync(join(dataDir, 'chats', file), '{}')
    ctx.projects.setFolder(project.id, repo)
    expect(files.map(file => existsSync(join(dataDir, 'chats', file)))).toEqual([false, false, true])
  })

  it('reuses a pin with differently typed folder case', async () => {
    const typed = join(dataDir, 'CAFE-SITE')
    if (!existsSync(typed)) return // Case-sensitive filesystems cannot alias spelling.
    const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Case' })
    ctx.projects.setFolder(project.id, typed)
    const send = async () => { const count = requests.length; ctx.projectChat.send(project.id, 'hi', bot.id); await until(() => requests.length > count) }
    await send()
    const pin = { repo: 'acme/project', branch: 'work', base: 'origin/main', commonDir: '/host/.git', folder: realpathSync.native(repo) }
    requests.at(-1)!.workspace!.github!.record(pin)
    await until(() => ctx.chats.history(projectChatId(project.id, bot.id)).at(-1)?.role === 'assistant')
    await send()
    expect(requests.at(-1)!.workspace!.github!.identity).toEqual(pin)
  })

  it('does not resurrect a pin when Clear runs during startup', async () => {
    const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Clear' })
    ctx.projects.setFolder(project.id, repo)
    const id = projectChatId(project.id, bot.id)
    const delayed: BotRuntime = { ...coder, id: 'delayed', async *chat(request) { requests.push(request); await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true })); request.workspace!.github!.record({ repo: 'acme/project', branch: 'work', commonDir: '/host/.git', base: '' }); yield { type: 'text', delta: '' } } }
    ctx.effect(() => ctx.runtimes.add(delayed))
    ctx.bots.update(bot.id, { runtime: 'delayed' })
    ctx.projectChat.send(project.id, 'hi', bot.id)
    await until(() => requests.length > 0)
    ctx.projectChat.clear(project.id, bot.id)
    await until(() => requests.at(-1)!.signal.aborted)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(existsSync(join(dataDir, 'chats', `${id}.github.json`))).toBe(false)
  })

  it('has a board task worked in the folder, showing what the agent runs', async () => {
    const coderBot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    ctx.projects.setFolder(project.id, testCheckout(dataDir, repo))
    ctx.projects.setAccess(project.id, 'full')
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu page', prompt: 'Add /menu with five dishes.', agentId: coderBot.id })
    const activity: string[] = []
    ctx.on('work/changed', work => {
      for (const state of work) if (state.activity !== undefined) activity.push(state.activity)
    })
    ctx.work.start(task.id)
    await until(() => ctx.projects.task(task.id)?.status === 'Review')
    const request = requests.at(-1)
    const worktree = ctx.projects.task(task.id)?.worktree
    expect(worktree).toBeDefined()
    expect(request?.workspace).toMatchObject({ folder: worktree, access: 'full' })
    expect(activity).toContain('Running npm test')
    expect(ctx.projects.task(task.id)?.result).toBe('Changed the menu page; the tests pass.')

    // A folder that is gone stops the task with a sentence, instead of working somewhere else.
    rmSync(repo, { recursive: true })
    const again = ctx.projects.createTask({ projectId: project.id, name: 'About page', agentId: coderBot.id })
    expect(() => ctx.work.start(again.id)).toThrow('Choose it in the project’s Folders.')
    expect(ctx.projects.task(again.id)).toMatchObject({ status: 'Backlog', waitNotice: expect.stringContaining('Choose it in the project’s Folders.') })
  })

  it('lets the local router and scheduler assign and run a plain-folder task and refuses a linked assignment', async () => {
    await ctx.plugin(Brakes)
    await ctx.plugin(router, { dataDir })
    await ctx.plugin(Desks)
    const self = ctx.nodes.self()
    const linked = { id: 'linked', name: 'Studio', state: 'online' as const, url: '', queued: [], linkedAt: 0 }
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([linked])
    const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(true)
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const { project, agents } = await ctx.desks.create({
        deskId: 'theme-studio', orgId: ctx.orgs.defaultOrg().id, atTheWindow: true,
        answers: {
          values: { folder: repo, name: 'Theme Studio', goal: 'Make a dark café theme without a logo.' },
          seats: { designer: { create: { name: 'Designer', runtime: 'coder' } }, reviewer: { create: { name: 'Reviewer', runtime: 'coder' } } },
          power: { 'project.review': 'person' },
        },
      })
      const builder = agents.find(agent => agent.role === 'builder')!
      const { handlers } = api
      const draft = { projectId: project.id, name: 'Create a theme' }
      await expect(handlers['tasks.create']!({ ...draft, ownerNode: linked.id })).rejects.toThrow(PLAIN_FOLDER_ELSEWHERE)
      expect(call).not.toHaveBeenCalled()
      expect(ctx.router.overview().projects[0]?.whyNot[linked.id]).toBe(PLAIN_FOLDER_ELSEWHERE)
      expect(ctx.router.status().projects[project.id]?.folder).toBe(true)

      const task = await handlers['tasks.create']!({ ...draft, ownerNode: self.id }) as Task
      expect(task.agentId).toBeUndefined()
      await ctx.plugin(Scheduler)
      await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Review')
      expect(requests.at(-1)?.workspace?.folder).toBe(realpathSync(repo))
      expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: self.id, agentId: builder.id })
      const done = await handlers['tasks.approve']!(task.id) as Task
      expect(done.status).toBe('Done')
      expect([done.branch, done.worktree, done.pr, done.mergeRequest]).toEqual([undefined, undefined, undefined, undefined])
    } finally { api.dispose() }
  })
  it.each(['editing', 'folder', 'commands', 'editing and commands'] as const)('keeps the exact folder delivery when access to %s blocks changes', async blocker => {
    await ctx.plugin(Brakes)
    await ctx.plugin(Desks)
    const file = 'theme.json'
    const feedback = 'Change the primary color.'
    const contents = ['{"primary":"#000000"}\n', '{"primary":"#006945"}\n']
    const hashes = contents.map(content => createHash('sha256').update(content).digest('hex'))
    const builds: string[] = []
    let probes = 0
    let releaseProbe!: () => void
    const checked = new Promise<void>(resolve => { releaseProbe = resolve })
    const requestGitHub = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    ctx.effect(() => ctx.runtimes.add({
      ...coder, id: 'designer',
      status: async () => ({ ...await coder.status(), id: 'designer' }),
      async *chat({ bot, workspace, messages }) {
        expect(workspace?.access).toBe('ask')
        expect(workspace?.allow).toBeUndefined()
        const prompt = messages.at(-1)?.content ?? ''
        if (bot.name === 'PerkOS access check') {
          probes += 1
          await checked
          expect(prompt).not.toContain('Run this exact command')
          const match = /Read (perkos-access-[\w-]+\.txt) and[^\n]+\nReplace its contents with "([^"]+)"/.exec(prompt)
          expect(match).not.toBeNull()
          const probe = join(workspace!.folder, match![1]!)
          const original = readFileSync(probe, 'utf8')
          writeFileSync(probe, match![2]! + '\n')
          yield { type: 'text', delta: original }
          return
        }
        expect(workspace?.folder).toBe(realpathSync(repo))
        writeFileSync(join(repo, file), contents[builds.length]!)
        builds.push(prompt)
        yield { type: 'text', delta: 'Theme file ready for review.' }
      },
    }))
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const { project, agents } = await ctx.desks.create({
        deskId: 'theme-studio', orgId: ctx.orgs.defaultOrg().id, atTheWindow: true,
        answers: {
          values: { folder: repo, name: 'Theme Studio', goal: 'Make a dark café theme.' },
          seats: { designer: { create: { name: 'Designer', runtime: 'designer' } }, reviewer: { create: { name: 'Reviewer', runtime: 'designer' } } },
          power: { 'project.review': 'person' },
        },
      })
      const builder = agents.find(agent => agent.role === 'builder')!
      const { handlers } = api
      expect(ctx.projects.setAutoRun(project.id, false).autoRun).not.toBe(true)
      const task = await handlers['tasks.create']!({ projectId: project.id, agentId: builder.id, name: 'Create a theme', files: [file] }) as Task
      await handlers['tasks.start']!(task.id)
      await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Review')
      const original = ctx.projects.task(task.id)!
      const delivery = original.folderDeliveries![0]!
      expect(delivery.files).toMatchObject([{ path: file, stored: true, sha256: hashes[0] }])
      const revision = reviewDeliveryRevision(original)
      const anchor = { kind: 'file', runId: delivery.runId, attempt: delivery.attempt, path: file, sha256: hashes[0] }

      const priorDenial = blocker === 'editing and commands' ? 'existing-command-block' : undefined
      if (blocker === 'commands' || priorDenial !== undefined) ctx.bots.observeCommand(builder.id, 'denied', project.id)
      if (priorDenial !== undefined) ctx.projects.record(task.id, { commandBlockId: priorDenial })
      if (blocker !== 'commands') {
        const folderReady = blocker !== 'folder'
        ctx.bots.saveAccessCheck(builder.id, {
          at: folderReady ? Date.now() : 0, projectId: project.id, folderReady,
          passed: { read: folderReady, edit: false, run: false, commit: false, github: true },
          skipped: { run: true, commit: true },
          ...(folderReady ? { editFailure: 'not-observed' as const } : {}),
        })
      }
      const receipt = await handlers[SEND_BACK_REVIEW_ANCHOR]!(task.id, feedback, revision, anchor)
      expect(receipt).toMatchObject({ status: 'recorded' })
      await expect(handlers[SEND_BACK_REVIEW_ANCHOR]!(task.id, feedback, revision, anchor)).resolves.toEqual(receipt)
      expect(ctx.projects.task(task.id)).toMatchObject({
        status: 'Backlog', attempt: original.attempt, folderDeliveries: [delivery],
        notes: [expect.objectContaining({ kind: 'send-back', text: feedback, reviewRevision: revision, reviewAnchor: anchor })],
      })
      if (blocker === 'commands') {
        await expect.poll(() => ctx.projects.task(task.id)).toMatchObject({
          dispatchState: 'failed', error: 'Designer cannot run commands.',
        })
        expect(ctx.bots.get(builder.id)?.commandDeniedUntil?.[project.id]).toBeDefined()
        expect(builds).toHaveLength(1)
        return
      }
      const waiting = blocker === 'folder' ? 'Access check failed.' : 'Access check failed for editing files.'
      expect(ctx.projects.task(task.id)).toMatchObject({
        dispatchState: 'prerequisite_wait', waitNotice: expect.stringContaining(waiting),
      })
      expect(ctx.projects.task(task.id)?.error).toBeUndefined()
      expect(ctx.projects.task(task.id)?.commandBlockId).toBe(priorDenial)
      expect(() => ctx.work.start(task.id)).toThrow(waiting)
      const actual = await vi.importActual<typeof import('../src/main/core/agent-access')>('../src/main/core/agent-access')
      vi.mocked(runAgentAccess).mockImplementationOnce(actual.runAgentAccess)
      await ctx.plugin(Scheduler)
      await ctx.scheduler.look()
      if (blocker !== 'folder') await handlers['bots.checkAccess']!(builder.id, project.id)
      await expect.poll(() => probes).toBe(1)
      expect(ctx.projects.task(task.id)?.attempt).toEqual(original.attempt)
      expect(ctx.work.states().filter(run => run.taskId === task.id)).toEqual([])
      expect(builds).toHaveLength(1)

      releaseProbe()
      await expect.poll(() => ctx.bots.get(builder.id)?.accessCheck).toMatchObject({
        folderReady: true, passed: { read: true, edit: true, run: false }, skipped: { run: true, commit: true },
      })
      if (priorDenial !== undefined) {
        await expect.poll(() => ctx.projects.task(task.id), { timeout: 8_000 }).toMatchObject({
          dispatchState: 'failed', error: 'Designer cannot run commands.', commandBlockId: priorDenial,
          attempt: original.attempt, folderDeliveries: [delivery],
        })
        expect(ctx.bots.get(builder.id)?.commandDeniedUntil?.[project.id]).toBeDefined()
        expect(builds).toHaveLength(1)
        return
      }
      await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 8_000 }).toBe('Review')
      const revised = ctx.projects.task(task.id)!
      expect(probes).toBe(1)
      expect(builds).toHaveLength(2)
      expect(builds.at(-1)).toContain(feedback)
      expect(revised.attempt?.runNumber).toBe((original.attempt?.runNumber ?? 0) + 1)
      expect(revised.folderDeliveries?.[0]).toEqual(delivery)
      expect(revised.folderDeliveries?.[1]).toMatchObject({
        runId: revised.attempt?.runId, files: [{ path: file, stored: true, sha256: hashes[1] }],
      })
    } finally {
      api.dispose()
      releaseProbe()
      requestGitHub.mockRestore()
    }
  }, 12_000)
})

describe('Claude Code and Codex as coding agents', () => {
  const input = { system: 'You are Builder.', prompt: 'Add a menu page.', model: '', cwd: '/work/cafe-site' }

  it('runs Claude Code with its own tools: edits in the folder and development commands in Ask first, anything in Full access', () => {
    const ask = CLAUDE_CODE.agent?.({ ...input, access: 'ask' })
    // dontAsk refuses whatever is not allowed beforehand; the rules travel as settings JSON, whole.
    expect(ask?.args).toEqual(expect.arrayContaining(['-p', '--permission-mode', 'dontAsk', '--append-system-prompt=You are Builder.']))
    expect(ask?.args).not.toContain('--tools')
    expect(ask?.args).not.toContain('--allowedTools')
    expect(ask?.args).not.toContain('--permission-prompts')
    const settings = JSON.parse(ask?.args[(ask.args.indexOf('--settings')) + 1] ?? '{}') as { permissions: { allow: string[] } }
    expect(settings.permissions.allow).toEqual(CLAUDE_ASK_TOOLS)
    expect(CLAUDE_ASK_TOOLS).toEqual(expect.arrayContaining(['Bash(npm test:*)', 'Edit(/**)']))
    expect(CLAUDE_ASK_TOOLS).not.toContain('Write')
    expect(CLAUDE_ASK_TOOLS.some(tool => tool.startsWith('Bash(git push') || tool.startsWith('Bash(rm') || tool.startsWith('Bash(curl'))).toBe(false)
    expect(ask?.stdin).toBe('Add a menu page.')
    expect(CLAUDE_CODE.agent?.({ ...input, access: 'full' }).args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']))
  })

  it('runs Codex in a sandbox that writes only inside the folder, or with no sandbox in Full access', () => {
    const ask = CODEX.agent?.({ ...input, access: 'ask' })
    expect(ask?.args).toEqual(expect.arrayContaining(['exec', '--json', '-C', '/work/cafe-site', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"']))
    expect(CODEX.agent?.({ ...input, access: 'full' }).args).toContain('--dangerously-bypass-approvals-and-sandbox')
  })

  it('reads the tools each agent used from its stream', () => {
    const claude: ReadState = { streamed: false, folder: '/work/cafe-site' }
    const started = CLAUDE_CODE.read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }] } }, claude)
    expect(started).toEqual([{ type: 'tool', tool: { id: 'tu1', name: 'bash', title: '$ npm test', state: 'running' } }])
    const ended = CLAUDE_CODE.read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: [{ type: 'text', text: '1 failed' }] }] } }, claude)
    expect(ended).toEqual([{ type: 'tool', tool: { id: 'tu1', name: 'bash', title: '$ npm test', state: 'failed', output: '1 failed' } }])
    const edit = CLAUDE_CODE.read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'Edit', input: { file_path: '/work/cafe-site/src/menu.tsx' } }] } }, claude)
    expect(edit[0]).toMatchObject({ tool: { name: 'edit', title: 'src/menu.tsx' } })

    expect(unwrapShell(`/bin/zsh -lc 'printf hi > hello.txt && npm test'`)).toBe('printf hi > hello.txt && npm test')
    expect(unwrapShell('npm test')).toBe('npm test')
    // The shell is the person's own: Linux keeps bash in /usr/bin, and Homebrew adds its own folder.
    expect(unwrapShell(`/usr/bin/bash -lc 'npm run typecheck'`)).toBe('npm run typecheck')
    expect(unwrapShell(`/opt/homebrew/bin/zsh -lc "npm run typecheck"`)).toBe('npm run typecheck')
    expect(unwrapShell(`/usr/local/bin/bash -c 'npm run typecheck'`)).toBe('npm run typecheck')
    expect(unwrapShell(`/tmp/tools/bash -lc 'npm run typecheck'`)).toBe(`/tmp/tools/bash -lc 'npm run typecheck'`)
    expect(unwrapShell(`/usr/bin/fish -c 'npm run typecheck'`)).toBe(`/usr/bin/fish -c 'npm run typecheck'`)
    expect(unwrapShell(`/usr/bin/env npm run typecheck`)).toBe('/usr/bin/env npm run typecheck')
    const codex: ReadState = { streamed: false, folder: '/work/cafe-site' }
    expect(CODEX.read({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'npm run build' } }, codex)).toEqual([{ type: 'tool', tool: { id: 'i1', name: 'bash', title: '$ npm run build', state: 'running' } }])
    expect(CODEX.read({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'npm run build', exit_code: 0, aggregated_output: 'built in 2s' } }, codex))
      .toEqual([{ type: 'tool', tool: { id: 'i1', name: 'bash', title: '$ npm run build', command: 'npm run build', state: 'done', output: 'built in 2s' } }, { type: 'command', outcome: 'ran' }])
    expect(CODEX.read({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: '/work/cafe-site/src/menu.tsx', kind: 'add' }] } }, codex)[0]).toMatchObject({ tool: { name: 'edit', title: 'src/menu.tsx', state: 'done' } })
  })
})
