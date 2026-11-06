import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task, WorkState } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, readPlan } from '../src/main/core/work'

let dataDir: string
let reply: (request: RuntimeChatRequest) => AsyncGenerator<string>

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-work-'))
  reply = async function* (request) {
    yield `Done: ${request.messages.at(-1)?.content.split('\n').find(line => line.startsWith('Your task:')) ?? ''}`
  }
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

/** A runtime whose answers the test sets through `reply`. */
const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    for await (const delta of reply(request)) yield { type: 'text', delta }
  },
}

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir })
  ctx.effect(() => ctx.runtimes.add(fake))
  return ctx
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

function setup(ctx: Context): { scout: string; task: (name: string, prompt?: string) => Task } {
  const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'fake', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
  return { scout: scout.id, task: (name, prompt = '') => ctx.projects.createTask({ projectId: project.id, name, prompt, agentId: scout.id }) }
}

describe('agents working their tasks', () => {
  it('moves a started task to In progress, streams the work, and waits in Review until the person approves', async () => {
    const ctx = await core()
    const { task } = setup(ctx)
    const menu = task('Write the menu')
    const seen: WorkState[][] = []
    ctx.on('work/changed', work => {
      seen.push(work)
    })

    ctx.work.start(menu.id)
    expect(ctx.projects.task(menu.id)?.status).toBe('In progress')
    await until(() => ctx.projects.task(menu.id)?.status === 'Review')
    expect(ctx.projects.task(menu.id)?.result).toBe('Done: Your task: Write the menu')
    expect(seen.some(work => work[0]?.state === 'working')).toBe(true)
    expect(ctx.work.states()).toEqual([])

    expect(ctx.work.approve(menu.id).status).toBe('Done')
    expect(ctx.projects.task(menu.id)?.result).toBe('Done: Your task: Write the menu')
    await ctx.fiber.dispose()
  })

  it('gives an agent one task at a time, and sends work back with the note and the last attempt', async () => {
    const ctx = await core()
    const { task } = setup(ctx)
    let release: () => void = () => undefined
    const prompts: string[] = []
    reply = async function* (request) {
      prompts.push(request.messages.at(-1)?.content ?? '')
      await new Promise<void>(resolve => { release = resolve })
      yield `attempt ${prompts.length}`
    }
    const first = task('Write the menu')
    const second = task('Price the drinks')
    ctx.work.start(first.id)
    ctx.work.start(second.id)
    await until(() => prompts.length === 1)
    expect(ctx.work.states().map(work => work.state)).toEqual(['working', 'queued'])
    release()
    await until(() => prompts.length === 2)
    release()
    await until(() => ctx.projects.task(second.id)?.status === 'Review')

    expect(() => ctx.work.sendBack(first.id, '  ')).toThrow('Say what to change')
    ctx.work.sendBack(first.id, 'Add prices.')
    await until(() => prompts.length === 3)
    expect(prompts[2]).toContain('this note: Add prices.')
    expect(prompts[2]).toContain('Your last attempt:\nattempt 1')
    release()
    await until(() => ctx.projects.task(first.id)?.result === 'attempt 3')
    await ctx.fiber.dispose()
  })

  it('returns a failed or stopped task to Backlog with the reason, and needs an agent to start', async () => {
    const ctx = await core()
    const { task } = setup(ctx)
    reply = async function* () {
      yield* []
      throw new Error('The model is busy.')
    }
    const failing = task('Write the menu')
    ctx.work.start(failing.id)
    await until(() => ctx.projects.task(failing.id)?.error === 'The model is busy.')
    expect(ctx.projects.task(failing.id)?.status).toBe('Backlog')

    reply = async function* (request) {
      await new Promise(resolve => request.signal.addEventListener('abort', resolve))
      yield 'too late'
    }
    const slow = task('Price the drinks')
    ctx.work.start(slow.id)
    await until(() => ctx.work.states()[0]?.state === 'working')
    ctx.work.stop(slow.id)
    await until(() => ctx.projects.task(slow.id)?.error === 'Stopped before it was done.')
    expect(ctx.projects.task(slow.id)?.status).toBe('Backlog')

    const project = ctx.projects.list()[0]
    const loose = ctx.projects.createTask({ projectId: project?.id ?? '', name: 'Nobody yet' })
    expect(() => ctx.work.start(loose.id)).toThrow('Give the task to an agent first.')
    await ctx.fiber.dispose()
  })

  it('asks Sparky for a plan for the project\'s team and adds nothing until the person accepts', async () => {
    const ctx = await core()
    const { scout } = setup(ctx)
    const [sparky] = ctx.bots.list()
    ctx.bots.update(sparky?.id ?? '', { runtime: 'fake' })
    let asked = ''
    reply = async function* (request) {
      asked = request.messages.at(-1)?.content ?? ''
      yield 'Here is the plan:\n{"tasks":[{"name":"Write the menu","prompt":"Six drinks.","agent":"scout","priority":"High"},'
      yield '{"name":"Hire a barista","agent":"Nobody","priority":"Urgent"},{"prompt":"no name"}]}'
    }
    const project = ctx.projects.list()[0]
    const plan = await ctx.work.plan(project?.id ?? '')
    expect(asked).toContain('- Scout: researcher')
    expect(asked).toContain('- Sparky: coordinator')
    expect(plan).toEqual([
      { name: 'Write the menu', prompt: 'Six drinks.', priority: 'High', agentId: scout },
      { name: 'Hire a barista', prompt: '', priority: 'Medium' },
    ])
    expect(ctx.projects.board(project?.id ?? '')).toEqual([])
    expect(() => readPlan('I could not plan that.', [])).toThrow('Sparky\'s plan could not be read.')
    await ctx.fiber.dispose()
  })
})
