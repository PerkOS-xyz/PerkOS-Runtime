import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { planFileOverlaps } from '../src/shared/plans'
import type { RosterNode } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { cleanPlanTasks, planPrompt, Plans, readDraft } from '../src/main/core/plan'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

const folders: string[] = []
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const roster: RosterNode[] = [
  { nodeId: 'laptop', name: 'Julio’s MacBook Pro', busy: 0, agents: [{ id: 'l-claude', name: 'Claude', role: 'designer' }] },
  { nodeId: 'studio', name: 'zkNexus’s Mac Studio', busy: 1, agents: [{ id: 's-codex', name: 'Codex', role: 'backend developer' }, { id: 's-claude', name: 'Claude', role: 'designer' }] },
]

describe('reading Sparky\'s draft', () => {
  it('matches each task to a computer and an agent by name, and keeps what each starts after to earlier tasks', () => {
    const requiresDesign = 'The API needs the menu design.'
    const requiresCopy = 'The API needs the copy.'
    const requiresApi = 'The copy needs the API schema.'
    const checkDesign = 'The check needs the menu design.'
    const reply = `Here is the plan:\n${JSON.stringify({ tasks: [
      { key: 'a', name: 'Design the menu page', prompt: 'One page.', acceptance: 'It shows every dish.', priority: 'High', agent: 'Claude' },
      { key: 'b', name: 'Add the booking API', agent: 'Codex', computer: 'Mac Studio', needs: { a: requiresDesign, c: requiresCopy } },
      { key: 'c', name: 'Write the copy', agent: 'Nobody', computer: 'Mac Studio', needs: { b: requiresApi } },
      { key: 'd', name: 'Check it', agent: 'Claude', computer: 'zkNexus’s Mac Studio', needs: { a: checkDesign } },
    ] })}\nThat is all.`
    const [design, api, copy, check] = readDraft(reply, roster, 'laptop', [], [requiresDesign, requiresCopy, requiresApi, checkDesign].join(' '))
    // Without a computer, this computer's agent of that name comes first.
    expect(design).toMatchObject({ name: 'Design the menu page', acceptance: 'It shows every dish.', priority: 'High', ownerNode: 'laptop', agentId: 'l-claude', deps: [] })
    // A task waits only for tasks before it, so no loop can form.
    expect(api).toMatchObject({ ownerNode: 'studio', ownerName: 'zkNexus’s Mac Studio', agentId: 's-codex', agentName: 'Codex', deps: [design?.id], priority: 'Medium' })
    expect(copy?.deps).toEqual([api?.id])
    // A computer with no agent of that name: Sparky there picks one.
    expect(copy?.ownerNode).toBe('studio')
    expect(copy?.agentId).toBeUndefined()
    expect(check).toMatchObject({ ownerNode: 'studio', agentId: 's-claude', deps: [design?.id] })
    expect(() => readDraft('No plan today.', roster, 'laptop')).toThrow(/could not be read/)
  })

  it('moves reviewer assignments to a builder on the same computer or leaves the agent empty', () => {
    const team: RosterNode[] = [
      { nodeId: 'build', name: 'Build Mac', busy: 0, agents: [
        { id: 'review', name: 'Critic', role: ' Reviewer ' },
        { id: 'other-review', name: 'Second critic', role: 'reviewer' },
        { id: 'builder', name: 'Maker', role: 'developer' },
      ] },
      { nodeId: 'review-only', name: 'Review Mac', busy: 0, agents: [{ id: 'only', name: 'Critic', role: 'reviewer' }] },
    ]
    const tasks = readDraft(JSON.stringify({ tasks: [
      { name: 'Build the API', agent: 'Critic', computer: 'Build Mac' },
      { name: 'Build the page', agent: 'Critic', computer: 'Review Mac' },
      { name: 'Build the menu', agent: 'Critic' },
    ] }), team, 'build')
    expect(tasks[0]).toMatchObject({ ownerNode: 'build', agentId: 'builder', agentName: 'Maker' })
    expect(tasks[1]).toMatchObject({ ownerNode: 'review-only', ownerName: 'Review Mac' })
    expect(tasks[1]?.agentId).toBeUndefined()
    expect(tasks[1]?.agentName).toBeUndefined()
    expect(tasks[2]).toMatchObject({ ownerNode: 'build', agentId: 'builder' })
  })

  it('keeps Git tasks and dependencies, and explains edits and omissions', () => {
    const notes: string[] = []
    const readPage = 'Tests and docs need the finished page.'
    const readTests = 'Delivery and docs need the test result.'
    const readDelivery = 'Docs need the delivery summary.'
    const tasks = readDraft(JSON.stringify({ tasks: [
      { key: 'a', name: 'Build the page', prompt: 'Fix the regression introduced in PR #312.' },
      { key: 'b', name: 'Deploy to the server', after: ['a'] },
      { key: 'c', name: 'Test the page', needs: { a: readPage, b: 'Tests need the deployed page.' } },
      { key: 'd', name: 'Finish delivery', prompt: 'Fix the test. Open a PR. Keep the regression coverage.', acceptance: 'Done means: the change is in a pull request', needs: { c: readTests } },
      { key: 'e', name: 'Polish the page', acceptance: 'A screenshot confirms the layout.', after: ['c'] },
      { key: 'f', name: 'Document the page', needs: { a: readPage, c: readTests, d: readDelivery } },
    ] }), roster, 'laptop', notes, [readPage, readTests, readDelivery, 'Tests need the deployed page.'].join(' '))
    expect(tasks.map(task => task.name)).toEqual(['Build the page', 'Test the page', 'Finish delivery', 'Document the page'])
    expect(tasks.map(task => task.deps)).toEqual([[], [tasks[0]?.id], [tasks[1]?.id], [tasks[0]?.id, tasks[1]?.id, tasks[2]?.id]])
    expect(tasks[0]?.prompt).toBe('Fix the regression introduced in PR #312.')
    expect(tasks[2]).toMatchObject({ prompt: 'Fix the test. Keep the regression coverage.', acceptance: '' })
    expect(notes).toEqual([
      expect.stringContaining('Deploy to the server'),
      expect.stringContaining('Open a PR.'),
      expect.stringContaining('Done means: the change is in a pull request'),
      expect.stringContaining('Polish the page'),
    ])
  })

  it.each([
    ["Fix the login bug and open a pull request.", "Fix the login bug.", "open a pull request."],
    ["Update the parser and commit the change.", "Update the parser.", "commit the change."],
    ["Done means: npm run typecheck and the whole test suite pass, the change is committed on the task's branch, and the result says what changed", "Done means: npm run typecheck and the whole test suite pass, and the result says what changed", "the change is committed on the task's branch"],
  ])('keeps the other work in a draft clause (%s)', (prompt, kept, removed) => {
    const notes: string[] = []
    const tasks = readDraft(JSON.stringify({ tasks: [{ name: 'Make the change', prompt }] }), roster, 'laptop', notes)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.prompt).toBe(kept)
    expect(notes).toEqual([expect.stringContaining('“' + removed + '”')])
  })

  it('cleans draft file lists and finds files shared by distinct tasks', () => {
    const tasks = readDraft(JSON.stringify({ tasks: [
      { key: 'a', name: 'First', files: [' src/shared.ts ', 'src/shared.ts', '', 42, 'src/first.ts'] },
      { key: 'b', name: 'Second', files: ['src/shared.ts'] },
      { key: 'c', name: 'Legacy' },
      { key: 'd', name: 'Malformed', files: 'src/shared.ts' },
    ] }), roster, 'laptop')
    expect(tasks[0]?.files).toEqual(['src/shared.ts', 'src/first.ts'])
    expect(tasks[1]?.deps).toEqual([tasks[0]?.id])
    expect(tasks[1]?.waitReasons?.[tasks[0]!.id]).toBe('Waits for First: both change `src/shared.ts`.')
    expect(tasks[2]?.files).toEqual([])
    expect(tasks[3]?.files).toEqual([])
    expect(planFileOverlaps(tasks)).toEqual([{ file: 'src/shared.ts', tasks: tasks.slice(0, 2) }])
    expect(planFileOverlaps(tasks.slice(1))).toEqual([])
    expect(planFileOverlaps([{ ...tasks[0]!, files: ['src/shared.ts', 'src/shared.ts'] }])).toEqual([])
    expect(planFileOverlaps([{ ...tasks[0]!, files: undefined }])).toEqual([])
    expect(cleanPlanTasks(tasks)[0]?.files).toEqual(tasks[0]?.files)
  })

  it('drops ordering between disjoint blocks and checks the request for a stated need', () => {
    const need = 'The test needs the finished report.'
    const [report, docs, test] = readDraft(JSON.stringify({ tasks: [
      { key: 'report', name: 'Build report', files: ['report.ts'] },
      { key: 'docs', name: 'Write docs', files: ['docs.md'], after: ['report'], needs: { report: 'The docs need the report.' } },
      { key: 'test', name: 'Test report', files: ['report.test.ts'], after: ['docs'], needs: { report: need } },
    ] }), roster, 'laptop', [], `Block 1. Build report. Block 2. Write docs and test the report. ${need}`)
    expect(docs?.deps).toEqual([])
    expect(test?.deps).toEqual([report?.id])
    expect(test?.waitReasons?.[report!.id]).toContain(need)
  })

  it('keeps ten tasks at most, each once, waiting only for tasks before it', () => {
    const many = Array.from({ length: 14 }, (_, index) => ({ id: `t${index}`, name: `Task ${index}`, deps: [`t${index + 1}`, `t${index - 1}`] }))
    const kept = cleanPlanTasks([...many, { id: 't0', name: 'Again' }, { id: '', name: 'No id' }, 'text'])
    expect(kept).toHaveLength(10)
    expect(kept[0]?.deps).toEqual([])
    expect(kept[3]?.deps).toEqual(['t2'])
  })

  it('drops copied file placeholders without losing real paths or creating overlaps', () => {
    const tasks = readDraft(JSON.stringify({ tasks: [
      { key: 'a', name: 'First', files: [' path of each file the task changes ', 'src/example.ts'] },
      { key: 'b', name: 'Second', files: ['path of each file the task changes'] },
    ] }), roster, 'laptop')
    expect(tasks.map(task => task.files)).toEqual([['src/example.ts'], []])
    expect(planFileOverlaps(tasks)).toEqual([])
  })
})

/** Sparky's answer to the next plan request. */
let draftReply = ''

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    prompts.push(request.messages.at(-1)?.content ?? '')
    yield { type: 'text', delta: draftReply }
  },
}
const prompts: string[] = []

async function core(): Promise<Context> {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-plan-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  await ctx.plugin(Plans)
  ctx.effect(() => ctx.runtimes.add(fake))
  const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')
  if (sparky !== undefined) ctx.bots.update(sparky.id, { ...sparky, runtime: 'fake' })
  return ctx
}

/** Each side takes what the other has, as a sync does. */
function swap(a: Context, b: Context, scope: string): void {
  b.oplog.apply(scope, a.oplog.since(scope, b.oplog.vector(scope)))
  a.oplog.apply(scope, b.oplog.since(scope, a.oplog.vector(scope)))
}

describe('a project\'s shared plan', () => {
  it('refuses direct materialization when the board uses assigned seats', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Workflow board' })
      draftReply = JSON.stringify({ tasks: [{ key: 'a', name: 'Design the booking page' }] })
      const draft = await ctx.plans.draft(project.id)
      ctx.oplog.write(`project:${project.id}`, 'project', project.id, {
        boardColumnsEnabled: true,
        desk: { id: 'desk', version: 1, name: 'Desk', descriptor: { columns: [
          { id: 'build', kind: 'build', label: 'Build', seat: 'builder' },
          { id: 'review', kind: 'review', label: 'Review', seat: 'reviewer' },
          { id: 'approve', kind: 'approve', label: 'Approve' },
          { id: 'done', kind: 'done', label: 'Done' },
        ] } },
      })
      expect(() => ctx.plans.approve(project.id, draft.id, true)).toThrow('board’s workflow')
      expect(ctx.projects.board(project.id)).toEqual([])
      expect(ctx.plans.get(project.id)).toMatchObject({ id: draft.id, state: 'plan_proposed' })
      expect(ctx.projects.project(project.id)?.autoRun).not.toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('adds consumers and their tests to a draft that changes a shared type', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Bookings', goal: '' })
      const folder = folders.at(-1)!
      mkdirSync(join(folder, 'src'))
      mkdirSync(join(folder, 'tests'))
      writeFileSync(join(folder, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '#booking': ['./src/index.ts'] } } }))
      writeFileSync(join(folder, 'src', 'booking.ts'), 'export interface Booking { seats: number }')
      writeFileSync(join(folder, 'src', 'index.ts'), 'export type { Booking } from "./booking"')
      writeFileSync(join(folder, 'src', 'page.tsx'), 'import type { Booking as Row } from "#booking"; export const seats = (row: Row) => row.seats')
      writeFileSync(join(folder, 'tests', 'page.test.ts'), 'import { seats } from "../src/page"')
      writeFileSync(join(folder, 'src', 'unrelated.ts'), '// import type { Booking } from "./booking"')
      const consumers = Array.from({ length: 31 }, (_, index) => `src/consumer-${index}.ts`)
      for (const file of consumers) writeFileSync(join(folder, file), 'import type { Booking } from "./booking.js"')
      ctx.projects.setFolder(project.id, folder)
      draftReply = JSON.stringify({ tasks: [
        { name: 'Require a date on Booking', files: ['src/booking.ts'] },
        { name: 'Show the date on the page', files: ['src/page.tsx'] },
      ] })

      const plan = await ctx.plans.draft(project.id)
      const expected = ['src/booking.ts', 'src/index.ts', 'src/page.tsx', 'tests/page.test.ts', ...consumers].sort()
      expect(plan.tasks[0]?.files?.toSorted()).toEqual(expected)
      expect(plan.tasks[1]?.deps).toEqual([plan.tasks[0]?.id])
      ctx.plans.approve(project.id, plan.id, false)
      expect(ctx.projects.board(project.id)[0]?.files?.toSorted()).toEqual(expected)
    } finally { await ctx.fiber.dispose() }
  })

  it('is drafted from every computer\'s agents, edited, and approved into the board once', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ name: 'Claude', role: 'designer', runtime: 'fake', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe site', goal: 'Take bookings online.' })
    // The kitchen computer announced its agents in the shared log.
    const kitchen = new OpLog(openDatabase(':memory:', MIGRATIONS), 'node-z', transactor(openDatabase(':memory:', MIGRATIONS)))
    kitchen.write('global', 'node', 'node-z', { name: 'Julio’s Kitchen Mac', busy: 2, agents: [{ id: 'k-codex', name: 'Codex', role: 'backend developer', business: 'My business' }, { id: 'k-other', name: 'Barista', role: 'coffee', business: 'Corner Shop' }, { id: 'k-sparky', name: 'Sparky', role: 'assistant', sparky: true }] })
    ctx.oplog.apply('global', kitchen.since('global', {}))
    expect(ctx.roster.list().map(node => node.name)).toEqual([ctx.nodes.self().name, 'Julio’s Kitchen Mac'])

    const brief = 'Take bookings for groups of up to six. The API needs the page’s booking fields.'
    draftReply = JSON.stringify({ tasks: [
      { key: 'a', name: 'Design the booking page', files: ['src/booking.tsx'], agent: 'Claude', prompt: 'Add the table picker, then open a PR.', acceptance: 'A guest can pick a table.' },
      { key: 'b', name: 'Add the booking API', agent: 'Codex', computer: 'Kitchen Mac', needs: { a: 'The API needs the page’s booking fields.' }, priority: 'High' },
      { key: 'c', name: 'Write the menu copy', agent: 'Claude' },
    ] })
    const events: Array<string | undefined> = []
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    ctx.on('plans/changed', (projectId, plan) => {
      if (projectId === project.id) events.push(plan?.state)
    })
    const plan = await ctx.plans.draft(project.id, { brief }).finally(async () => {
      try { await vi.advanceTimersByTimeAsync(0) }
      finally { vi.useRealTimers() }
    })
    expect(plan).toMatchObject({ state: 'plan_proposed', byName: ctx.nodes.self().name })
    expect(plan.notes).toEqual([expect.stringContaining('open a PR.')])
    expect(plan.tasks[0]?.prompt).toBe('Add the table picker.')
    // What the person asked is what Sparky plans.
    expect(prompts.at(-1)).toContain('The person asks you to plan this, and only this:\nTake bookings for groups of up to six.')
    expect(prompts.at(-1)).toContain('new tasks that do what the person asks')
    expect(prompts.at(-1)).toContain('An agent with the role reviewer gets no task of the plan, since it reviews what the others build.')
    expect(prompts.at(-1)).toContain('The plan holds no task that publishes or releases anything to a server: the person does that after the merge.')
    expect(prompts.at(-1)).toContain('repository-relative files')
    expect(prompts.at(-1)).toContain('\"files\":[\"path of each file the task changes\"]')
    expect(ctx.plans.get(project.id)?.id).toBe(plan.id)
    expect(events).toEqual(['plan_proposed'])
    // Sparky saw both computers, their load, and only the agents of the project's business, without the coordinators.
    expect(prompts.at(-1)).toContain('Kitchen Mac (offline, 2 tasks running)')
    expect(prompts.at(-1)).toContain('- Codex: backend developer')
    expect(prompts.at(-1)).not.toContain('Barista')
    expect(prompts.at(-1)).not.toMatch(/- Sparky:/)
    const [design, api, copy] = plan.tasks
    expect(design).toMatchObject({ agentId: claude.id, ownerNode: ctx.nodes.self().id })
    expect(api).toMatchObject({ agentId: 'k-codex', ownerNode: 'node-z', deps: [design?.id] })

    // The person drops the copy task and approves; the board gets the rest, with what each waits for.
    const edited = ctx.plans.update(project.id, plan.id, plan.tasks.filter(task => task.id !== copy?.id))
    expect(edited.tasks).toHaveLength(2)
    expect(edited.notes).toEqual(plan.notes)
    expect(edited.tasks[0]?.files).toEqual(['src/booking.tsx'])
    const approved = ctx.plans.approve(project.id, plan.id, true)
    expect(approved.state).toBe('materialized')
    expect(ctx.plans.get(project.id)).toBeUndefined()
    expect(ctx.projects.project(project.id)?.autoRun).toBe(true)
    const board = ctx.projects.board(project.id)
    expect(board.map(task => task.id)).toEqual([design?.id, api?.id])
    expect(board[0]).toMatchObject({ name: 'Design the booking page', acceptance: 'A guest can pick a table.', agentName: 'Claude', status: 'Backlog' })
    expect(board[1]).toMatchObject({ parents: [design?.id], ownerNode: 'node-z', ownerName: 'Julio’s Kitchen Mac', agentId: 'k-codex', priority: 'High' })
    expect(board[1]?.notes?.[0]?.text).toBe('Waits for Design the booking page: the request says “The API needs the page’s booking fields.”')

    // Approving again adds nothing; an old plan cannot be edited.
    const vector = ctx.oplog.vector(`project:${project.id}`)
    ctx.plans.approve(project.id, plan.id, true)
    expect(ctx.oplog.vector(`project:${project.id}`)).toEqual(vector)
    expect(() => ctx.plans.update(project.id, plan.id, [])).toThrow(/already on the board/)
    await ctx.fiber.dispose()
  })

  it('refuses to approve a plan that was dropped or that a new draft replaced', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe site' })
    draftReply = JSON.stringify({ tasks: [{ key: 'a', name: 'Design the booking page' }] })
    const dropped = await ctx.plans.draft(project.id)
    ctx.plans.discard(project.id, dropped.id)
    expect(() => ctx.plans.approve(project.id, dropped.id, true)).toThrow('That plan was replaced or dropped. Look at the current one.')
    // Nothing reached the board, and the board was not turned on.
    expect(ctx.projects.board(project.id)).toEqual([])
    expect(ctx.projects.project(project.id)?.autoRun).not.toBe(true)

    const first = await ctx.plans.draft(project.id)
    draftReply = JSON.stringify({ tasks: [{ key: 'a', name: 'Add the booking API' }] })
    const second = await ctx.plans.draft(project.id)
    expect(() => ctx.plans.approve(project.id, first.id, true)).toThrow('That plan was replaced or dropped. Look at the current one.')
    expect(ctx.projects.board(project.id)).toEqual([])
    expect(ctx.projects.project(project.id)?.autoRun).not.toBe(true)
    // The plan that is waiting still goes on the board, and approving it again adds nothing.
    expect(ctx.plans.approve(project.id, second.id, false).state).toBe('materialized')
    expect(ctx.projects.board(project.id).map(task => task.name)).toEqual(['Add the booking API'])
    expect(ctx.plans.approve(project.id, second.id, false).state).toBe('materialized')
    await ctx.fiber.dispose()
  })

  it('gives the same board without conflicts when two computers approve the same plan at once', async () => {
    const laptop = await core()
    const studio = await core()
    const project = laptop.projects.create({ orgId: laptop.orgs.active(), name: 'Cafe site' })
    studio.projects.adopt({ id: project.id, name: project.name })
    const scope = `project:${project.id}`
    draftReply = JSON.stringify({ tasks: [{ key: 'a', name: 'Design the booking page', files: ['booking.ts'] }, { key: 'b', name: 'Add the booking API', files: ['booking.ts'] }] })
    const plan = await laptop.plans.draft(project.id)
    swap(laptop, studio, scope)
    expect(studio.plans.get(project.id)?.tasks.map(task => task.name)).toEqual(['Design the booking page', 'Add the booking API'])

    laptop.plans.approve(project.id, plan.id, false)
    studio.plans.approve(project.id, plan.id, false)
    swap(laptop, studio, scope)
    swap(laptop, studio, scope)
    for (const each of [laptop, studio]) {
      expect(each.oplog.conflicts(scope)).toEqual([])
      expect(each.projects.board(project.id).map(task => task.name)).toEqual(['Design the booking page', 'Add the booking API'])
    }
    await laptop.fiber.dispose()
    await studio.fiber.dispose()
  })
})

it.each([1000, 600, 0])('includes the project size limits in the plan unless disabled (%s)', mergeMaxLines => {
  const prompt = planPrompt({
    project: { id: 'p', orgId: 'o', name: 'Project', goal: '', createdAt: 0, updatedAt: 0, mergeMaxLines, mergeMaxDiff: 200000 },
    business: 'Business', board: [], computers: [],
  })
  if (mergeMaxLines === 0) expect(prompt).not.toContain('Each task must fit in')
  else expect(prompt).toContain(`Each task must fit in ${mergeMaxLines.toLocaleString('en-US')} changed lines and 200,000 characters of diff, tests included. If a piece of work is larger, make it two or more tasks with an order between them.`)
})
