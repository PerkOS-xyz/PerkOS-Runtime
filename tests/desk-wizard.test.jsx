// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answersOf, firstProblem, firstTaskPreview, firstTaskSeat, repositoryLines, seatCandidates, startState, stepProblem, summary, withLook } from '../src/shared/desk-wizard'
import { isActivity } from '../src/shared/chats'
import { checkAnswers, deskCard, readDesk } from '../src/shared/desks'
import { sparkyOf } from '../src/shared/setup'
import { DeskPicker, DeskWizard } from '../src/renderer/src/desks/DeskWizard'
import { ShotDeskWizard } from '../src/renderer/src/ShotDeskWizard'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Desks } from '../src/main/plugins/desks'
import { sharedData } from './shared-data'

const supportDesk = readDesk(JSON.parse(readFileSync(join(__dirname, '../docs/desks/support-triage.json'), 'utf8')))
const operationsDesk = readDesk(JSON.parse(readFileSync(join(__dirname, '../docs/desks/operations-routine.json'), 'utf8')))

const bundledDesks = JSON.parse(readFileSync(join(__dirname, '../src/main/plugins/desks/public-snapshot.json'), 'utf8')).desks.map(readDesk)
const desk = bundledDesks.find(desk => desk.id === 'development')
const socialVideoCard = bundledDesks.find(desk => desk.id === 'social-video')
const socialVideo = readDesk({ ...socialVideoCard, release: { tag: socialVideoCard.release, commit: 'e'.repeat(40) } })
const runtime = (id, more = {}) => ({ id, label: id === 'claude-code' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Ollama', where: 'On this computer', local: true, state: 'ready', detail: 'Ready.', models: ['m1', 'm2'], defaultModel: 'm1', actions: [], ...more })
const runtimes = [
  runtime('codex', { modelCatalog: [{ slug: 'm1', displayName: 'Codex Model One', contextWindow: 500_000 }] }),
  runtime('claude-code'),
  runtime('ollama', { state: 'needs-setup', detail: 'Start Ollama first.' }),
]
const bot = (id, more = {}) => ({ id, name: id, role: 'builder', orgId: 'o1', runtime: 'codex', model: '', instructions: '', createdAt: 1, ...more })
const sparky = bot('sparky', { name: 'Sparky', role: '', avatar: 'sparky', orgId: undefined })
const look = { folder: '/Users/me/cafe', name: 'cafe', repo: true, github: 'example/cafe-site', branch: 'main', changed: 0, setup: { label: 'Setup', command: 'npm ci', runsInAskFirst: true }, checks: [{ label: 'Tests', command: 'npm test', runsInAskFirst: true }, { label: 'End to end', command: 'npm run e2e && ./deploy.sh', runsInAskFirst: false }] }

it('shows one Sparky line with the takeover order in each new project chat', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-desk-takeover-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Desks)
    ctx.runtimes.add({ id: 'codex', status: async () => runtime('codex') })
    ctx.nodes.rename('Studio')
    const orgId = ctx.orgs.active()
    const blank = ctx.projects.create({ orgId, name: 'Blank project' })
    ctx.projects.initializeTaskRouting(blank.id)
    const { project } = await ctx.desks.create({
      deskId: 'development', orgId, atTheWindow: true,
      answers: {
        values: { folder: dataDir, name: 'Cafe site', goal: 'Guests can book a table.' },
        seats: { builder: { create: { name: 'Builder', runtime: 'codex' } } },
      },
    })
    for (const id of [blank.id, project.id]) {
      const history = ctx.projectChat.history(id)
      expect(history).toEqual([expect.objectContaining({
        botId: sparkyOf(ctx.bots.list()).id, role: 'assistant',
        content: 'Studio is first in the routing and merging takeover orders. Change them in Project settings, Routing.',
      })])
      expect(isActivity(history[0])).toBe(false)
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('does not choose a first-task builder for ambiguous imports or catalogue Desks', () => {
  const imported = readDesk({ ...supportDesk, id: 'inbox-response', name: 'Inbox Response' })
  const preview = 'local-import-' + 'b'.repeat(24)
  const seat = imported.seats[0]
  expect(firstTaskSeat(imported, preview)?.id).toBe('triage')
  expect(firstTaskSeat(imported, imported.id)).toBeUndefined()
  expect(firstTaskSeat({ ...imported, seats: [seat, { ...seat, id: 'alternate' }] }, preview)).toBeUndefined()
  expect(firstTaskSeat({ ...imported, seats: [{ ...seat, optional: true }] }, preview)).toBeUndefined()
  expect(firstTaskSeat({ ...imported, repository: 'https://example.test/standalone' }, preview)).toBeUndefined()
})

it('offers the first Social Video task only for the pinned official release and its required Researcher', () => {
  const imported = 'local-import-' + 'c'.repeat(24)
  const researcher = firstTaskSeat(socialVideo)
  expect(researcher).toMatchObject({ id: 'researcher', role: 'builder', name: 'Researcher' })
  expect(researcher.uses ?? []).toEqual([])
  expect(firstTaskSeat(socialVideo, socialVideo.id)).toBe(researcher)
  expect(firstTaskSeat(socialVideoCard, socialVideoCard.id)).toBeUndefined()
  expect(firstTaskSeat({ ...socialVideo, repository: 'https://github.com/PerkOS-xyz/PerkOS-Desk-Research' })).toBeUndefined()
  expect(firstTaskSeat(socialVideo, imported)).toBeUndefined()
  expect(firstTaskSeat({ ...socialVideo, repository: undefined, release: undefined }, imported)).toBeUndefined()
  for (const modified of [{ optional: true }, { role: 'reviewer' }, { uses: ['video.trim'] }]) {
    const changed = { ...socialVideo, seats: socialVideo.seats.map(seat => seat === researcher ? { ...seat, ...modified } : seat) }
    expect(firstTaskSeat(changed)).toBeUndefined()
  }
})

it('previews the seated Social Video Researcher and rejects agents that cannot work in the folder', () => {
  const researcher = bot('lee', { name: 'Lee', model: 'm2' })
  const reviewer = bot('reviewer', { role: 'reviewer' })
  const mistakenSparky = { ...sparky, role: 'builder' }
  const team = [mistakenSparky, researcher, reviewer]
  const available = [runtime('codex', { tools: true })]
  const state = withLook(socialVideo, startState(socialVideo, team, available, 'o1'), { ...look, repo: false }, false)
  const preview = (agentId, choices = available) => firstTaskPreview(socialVideo, {
    ...state, seats: { ...state.seats, researcher: { kind: 'agent', agentId } },
  }, team, choices, socialVideo.id)
  const ready = preview(researcher.id)
  expect(ready.problem).toBeUndefined()
  expect(ready.lines).toEqual(expect.arrayContaining([
    { label: 'Builder', value: 'Lee · Researcher' }, { label: 'Computer', value: 'This computer' }, { label: 'Access', value: 'Ask first' },
  ]))
  expect(ready.lines.some(line => line.label === 'Required capabilities')).toBe(false)
  expect(preview(reviewer.id).problem).toBe('Choose the builder in the team step.')
  expect(preview(mistakenSparky.id).problem).toBe('Choose the builder in the team step.')
  expect(preview(researcher.id, [runtime('codex', { tools: false })]).problem).toBe('Choose a runtime that can work in the Social Video folder.')
})

describe('what the wizard starts with', () => {
  it('gives the team no power the person did not choose, and seats who is already here', () => {
    const empty = startState(desk, [sparky], runtimes, 'o1')
    expect(empty.power).toEqual({ access: 'ask', allow: '', review: 'person', merger: '', mergeAfterApproval: false, selfRepair: true })
    // Nobody here yet: the one seat that must be filled proposes a new agent on something that is ready; the others stay empty.
    expect(empty.seats).toEqual({ builder: { kind: 'new', name: 'Builder', runtime: 'codex', model: '', instructions: '', dailyTokens: 0 }, reviewer: { kind: 'empty' }, 'second-builder': { kind: 'empty' } })

    const team = [sparky, bot('ada'), bot('rev', { role: ' Reviewer ', runtime: 'claude-code' }), bot('other', { orgId: 'o2' }), bot('free', { orgId: undefined })]
    const seated = startState(desk, team, runtimes, 'o1', { name: 'Cafe site', goal: 'Guests can book a table.' })
    // An agent of no business is offered, never seated for the person: the seat that may stay empty does.
    expect(seated.seats).toEqual({ builder: { kind: 'agent', agentId: 'ada' }, reviewer: { kind: 'agent', agentId: 'rev' }, 'second-builder': { kind: 'empty' } })
    // The seat that must be filled takes it when the business has nobody of its own.
    expect(startState(desk, [sparky, bot('free', { orgId: undefined })], runtimes, 'o1').seats['builder']).toEqual({ kind: 'agent', agentId: 'free' })
    // A reviewer is seated, so a reviewer agent reviews; and what was talked through is already answered.
    expect(seated.power.review).toBe('reviewer')
    expect(seated.values).toEqual({ name: 'Cafe site', goal: 'Guests can book a table.' })
  })

  it('offers a seat only to agents that can take it', () => {
    const team = [sparky, bot('ada'), bot('rev', { role: 'reviewer', runtime: 'claude-code' }), bot('rev-codex', { role: 'reviewer', runtime: 'codex' }), bot('other', { orgId: 'o2' }), bot('free', { orgId: undefined })]
    const state = startState(desk, team, runtimes, 'o1')
    const names = (seat) => seatCandidates(desk.seats.find(each => each.id === seat), team, 'o1', state).map(each => each.id)
    // Never Sparky, never an agent of another business; an agent of no business works anywhere, and
    // sits in no seat until the person picks it, so every seat it could take offers it.
    expect(names('builder')).toEqual(['ada', 'free'])
    expect(names('second-builder')).toEqual(['free'])
    // The reviewer's seat: the role reviewer, on something that can review, including Codex.
    expect(names('reviewer')).toEqual(['rev', 'rev-codex'])
    // A reviewer builds nothing: it is offered no other seat, and nobody else is offered the reviewer's.
    const open = { ...state, seats: { builder: { kind: 'empty' }, reviewer: { kind: 'empty' }, 'second-builder': { kind: 'empty' } } }
    expect(seatCandidates(desk.seats[0], team, 'o1', open).map(each => each.id)).toEqual(['ada', 'free'])
    expect(seatCandidates(desk.seats[1], team, 'o1', open).map(each => each.id)).toEqual(['rev', 'rev-codex'])
  })

  it('proposes the name from the repository until the person types their own', () => {
    const start = startState(desk, [sparky], runtimes, 'o1')
    expect(withLook(desk, start, look, false).values).toEqual({ folder: '/Users/me/cafe', name: 'cafe-site' })
    expect(withLook(desk, start, { ...look, github: undefined }, false).values['name']).toBe('cafe')
    expect(withLook(desk, { ...start, values: { name: 'My own name' } }, look, true).values['name']).toBe('My own name')
  })

  it('says what a folder means for the work', () => {
    expect(repositoryLines(look).map(line => line.tone)).toEqual(['ok', 'ok'])
    expect(repositoryLines({ ...look, repo: false })).toEqual([{ tone: 'warn', text: 'This folder is not a git repository. Agents work straight in the folder, and approved work ends with no pull request.' }])
    expect(repositoryLines({ ...look, github: undefined })[0]).toEqual({ tone: 'warn', text: 'A git repository with no origin on GitHub. Each task gets its own branch, and no pull request is opened.' })
    expect(repositoryLines({ ...look, changed: 3 }).at(-1)?.text).toBe('3 files have changes that are not committed. Tasks do not see them.')
  })
})

describe('what stops a step, and what is sent', () => {
  const ready = () => {
    const state = withLook(desk, startState(desk, [sparky], runtimes, 'o1'), look, false)
    return { ...state, values: { ...state.values, goal: 'Guests can book a table.' } }
  }

  it('names what is missing, one step at a time', () => {
    const start = startState(desk, [sparky], runtimes, 'o1')
    expect(stepProblem(desk, 0, start, [sparky], 'o1')).toBe('Choose the folder first.')
    expect(stepProblem(desk, 1, withLook(desk, start, look, false), [sparky], 'o1')).toBe('Still to answer: What should be true in this repository when the project is done?')
    const state = ready()
    expect(firstProblem(desk, state, [sparky], 'o1')).toBeUndefined()
    const seat = (choice) => ({ ...state, seats: { ...state.seats, builder: choice } })
    expect(stepProblem(desk, 2, seat({ kind: 'empty' }), [sparky], 'o1')).toBe('Builder needs an agent.')
    expect(stepProblem(desk, 2, seat({ kind: 'new', name: ' ', runtime: 'codex', model: '', instructions: '', dailyTokens: 0 }), [sparky], 'o1')).toBe('Builder: the new agent needs a name.')
    expect(stepProblem(desk, 2, seat({ kind: 'new', name: 'sparky', runtime: 'codex', model: '', instructions: '', dailyTokens: 0 }), [sparky], 'o1')).toMatch(/Sparky already coordinates every project/)
    expect(stepProblem(desk, 2, seat({ kind: 'new', name: 'Builder', runtime: '', model: '', instructions: '', dailyTokens: 0 }), [sparky], 'o1')).toBe('Builder: choose what the new agent runs on.')
    expect(stepProblem(desk, 2, seat({ kind: 'agent', agentId: 'gone' }), [sparky], 'o1')).toBe('Choose who sits as Builder again.')
    // A reviewer agent cannot be chosen to review while nobody sits in a reviewer's seat.
    expect(firstProblem(desk, { ...state, power: { ...state.power, review: 'reviewer' } }, [sparky], 'o1')).toEqual({ step: 3, problem: 'Nobody sits in a reviewer\'s seat. Choose You to review, or go back and seat a reviewer.' })
    expect(stepProblem(desk, 3, { ...state, power: { ...state.power, merger: 'reviewer' } }, [sparky], 'o1')).toBe('The seat chosen to merge has nobody in it.')
  })

  it('sends only what the person moved, and what the desk asked for', () => {
    const state = ready()
    const plain = answersOf(desk, state, true)
    expect(plain).toEqual({ values: { folder: '/Users/me/cafe', name: 'cafe-site', goal: 'Guests can book a table.' }, seats: { builder: { create: { name: 'Builder', runtime: 'codex' } } }, power: { 'project.review': 'person' } })
    // The core takes exactly this: the same check it runs before making anything.
    expect(checkAnswers(desk, plain)).toEqual(plain)
    const manual = answersOf(desk, { ...state, power: { ...state.power, autoRun: false } }, true)
    expect(checkAnswers(desk, manual).power['project.autoRun']).toBe(false)

    const moved = { ...state, seats: { ...state.seats, reviewer: { kind: 'new', name: 'Reviewer', runtime: 'claude-code', model: 'm2', instructions: '', dailyTokens: 200000 } }, power: { access: 'ask', allow: 'npm run e2e\n\n  npm run lint  ', review: 'reviewer', merger: 'reviewer', mergeAfterApproval: true, selfRepair: false, autoRun: true } }
    const sent = answersOf(desk, moved, true)
    expect(sent.power).toEqual({ 'project.allow': ['npm run e2e', 'npm run lint'], 'project.review': 'reviewer', 'project.autoRun': true, 'project.merger': { seat: 'reviewer' }, 'project.mergeAfterApproval': true, 'project.selfRepair': false })
    expect(sent.seats['reviewer']).toEqual({ create: { name: 'Reviewer', runtime: 'claude-code', model: 'm2', dailyTokens: 200000 } })
    expect(checkAnswers(desk, sent)).toEqual(sent)
    // What is written and sent is cleaned the way a desk file is held: nothing unseen is kept, and a one-line answer is one line.
    const unseen = String.fromCodePoint(0x200b)
    const dirty = checkAnswers(desk, { values: { folder: '/tmp/x', name: `Cafe${unseen} site\nsecond line`, goal: `Guests can book.${String.fromCodePoint(0x202e)}\nAnd pay.` }, seats: { builder: { create: { name: 'Builder', runtime: 'codex', model: `fast${unseen}`, instructions: `Do it.${unseen}\nThen say so.` } } }, power: {} })
    expect(dirty.values).toEqual({ folder: '/tmp/x', name: 'Cafe site second line', goal: 'Guests can book.\nAnd pay.' })
    expect(dirty.seats.builder).toEqual({ create: { name: 'Builder', runtime: 'codex', model: 'fast', instructions: 'Do it.\nThen say so.' } })
    // With Full access the list of allowed commands means nothing and is not sent.
    expect(answersOf(desk, { ...moved, power: { ...moved.power, access: 'full' } }, true).power).toMatchObject({ 'project.access': 'full' })
    expect(answersOf(desk, { ...moved, power: { ...moved.power, access: 'full' } }, true).power['project.allow']).toBeUndefined()
    // Away from the computer's own window, who merges, merging after approval and stuck work are not sent at all.
    expect(answersOf(desk, moved, false).power).toEqual({ 'project.allow': ['npm run e2e', 'npm run lint'], 'project.review': 'reviewer', 'project.autoRun': true })
  })

  it('says on the last screen what will be made and marks what gives the team more reach', () => {
    const state = ready()
    const lines = summary(desk, state, [sparky], runtimes, 'Two-Table Cafe')
    expect(lines.project.map(line => line.value)).toEqual(['cafe-site, in Two-Table Cafe', 'Guests can book a table.', '/Users/me/cafe on this computer', 'example/cafe-site on GitHub'])
    expect(lines.team.map(line => line.value)).toEqual(['Builder, a new agent on Codex, with no daily limit', 'Nobody', 'Nobody'])
    expect(lines.reach.map(line => [line.label, line.value, line.more === true])).toEqual([['Access', 'Ask first', false], ['Review', 'You', false], ['Who merges', 'You, on GitHub', false], ['After you approve', 'Ask me to merge', false], ['Stuck work', 'Sparky moves it', false], ['The board runs on its own', 'Yes if the project starts with an eligible builder', false]])
    expect(lines.makes).toBe('Creating makes 1 project and 1 new agent. No task starts: the board is empty until you add work.')
    // The check with something chained to it is said before the person creates anything.
    expect(lines.warnings).toEqual(['With Ask first this will not run: npm run e2e && ./deploy.sh'])
    const more = summary(desk, { ...state, power: { ...state.power, access: 'full', autoRun: true, mergeAfterApproval: true } }, [sparky], runtimes, 'Two-Table Cafe')
    expect(more.reach.filter(line => line.more === true).map(line => line.label)).toEqual(['Access', 'After you approve', 'The board runs on its own'])
    expect(more.warnings).toEqual([])
    expect(summary(desk, withLook(desk, state, { ...look, checks: [] }, true), [sparky], runtimes, 'Cafe').warnings).toContain('No checks were found in this repository. Without one, approved work waits for you to merge it.')
  })
})

describe('the wizard in the window', () => {
  let root
  let container
  let create
  beforeEach(() => {
    vi.useFakeTimers()
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    create = vi.fn(async input => ({ project: { id: 'p9', orgId: input.orgId, name: 'cafe-site', goal: '', createdAt: 1, updatedAt: 1 }, agents: [] }))
    window.perkos = {
      desks: {
        picker: async () => ({
          desks: bundledDesks.map(template => ({
            ...deskCard(template), ...(template.repository === undefined ? {} : { unavailable: 'Offline' }),
          })),
          offlineSince: new Date(2026, 10, 20).getTime(),
        }),
        get: async () => desk, pickFolder: async () => look, look: async () => look, create,
      },
      folders: { info: async () => ({ picker: true, home: '/Users/me', example: '/Users/me/Projects' }) },
    }
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(() => {
    try {
      act(() => root.unmount())
      container.remove()
      delete window.perkos
    } finally {
      vi.useRealTimers()
    }
  })

  const button = (label) => [...container.querySelectorAll('button')].find(each => each.textContent === label)
  const click = async (label) => { await act(async () => { button(label).click() }) }
  /** The last screen takes a press only a moment after it appears. */
  const read = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(650) }) }
  const type = async (selector, value) => {
    const element = container.querySelector(selector)
    const setter = Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set
    await act(async () => { setter.call(element, value); element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })) })
  }

  it('offers the desks this computer has, and a blank project as before', async () => {
    const picked = vi.fn(); const blank = vi.fn()
    await act(async () => { root.render(<DeskPicker onPick={picked} onBlank={blank} onClose={() => {}} />) })
    await act(async () => {})
    const cards = [...container.querySelectorAll('.desk-card')]
    const card = name => cards.find(each => each.querySelector('b')?.textContent === name)
    expect(cards.map(each => each.querySelector('b').textContent)).toEqual(['Development', 'Social Video', 'Theme Studio', 'Blank project'])
    expect(container.querySelector('.desk-card small').textContent).toBe('Public')
    expect(card('Social Video').disabled).toBe(true)
    expect(container.querySelector('[role="status"]').textContent).toBe(`Showing the desks from ${new Date(2026, 10, 20).toLocaleDateString()}. Could not reach PerkOS just now.`)
    await act(async () => { card('Theme Studio').click() })
    expect(picked).toHaveBeenCalledExactlyOnceWith('theme-studio')
    await act(async () => { card('Blank project').click() })
    expect(blank).toHaveBeenCalledOnce()
  })

  it('loads the local template cohorts on demand and shows both denominators', async () => {
    const activationSummary = vi.fn(async () => [{ deskId: 'development', version: 2, created: 5, activated: 3, repeated: 1 }])
    window.perkos.desks.activationSummary = activationSummary
    await act(async () => root.render(<DeskPicker usageOrgId="o1" onPick={() => {}} onBlank={() => {}} onClose={() => {}} />))
    expect(activationSummary).not.toHaveBeenCalled()
    await click('Desk usage on this computer')
    expect(activationSummary).toHaveBeenCalledOnce()
    const row = container.querySelector('[aria-label="Desk usage by version"] tbody tr')
    expect(row.querySelector('th').textContent).toBe('Development')
    expect([...row.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['2', '5', '3 / 5', '1 / 3'])
  })

  it('opens a Desk preview only when the native file picker returns an import', async () => {
    const picked = vi.fn()
    const importFile = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Choose a Desk JSON file.')).mockResolvedValueOnce('local-preview')
    window.perkos.desks.importFile = importFile
    await act(async () => root.render(<DeskPicker onPick={picked} onBlank={() => {}} onClose={() => {}} />))
    await click('Import Desk file')
    expect(picked).not.toHaveBeenCalled()
    await click('Import Desk file')
    expect(container.querySelector('[role="alert"]').textContent).toBe('Choose a Desk JSON file.')
    await click('Import Desk file')
    expect(picked).toHaveBeenCalledExactlyOnceWith('local-preview')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('checks the desk catalogue every ten seconds while the picker is open', async () => {
    const getCatalogue = vi.fn(async () => ({ desks: [] }))
    const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
    await act(async () => root.render(<DeskPicker getCatalogue={getCatalogue} onPick={() => {}} onBlank={() => {}} onClose={() => {}} />))
    await advance(9_999)
    expect(getCatalogue).toHaveBeenCalledOnce()
    await advance(1)
    expect(getCatalogue).toHaveBeenCalledTimes(2)
    await act(async () => root.render(null))
    await advance(10_000)
    expect(getCatalogue).toHaveBeenCalledTimes(2)
  })

  it('offers repository desks as cards and disables one with no published release', async () => {
    const fromRepository = deskCard(readDesk({ ...desk, id: 'research', name: 'Research',
      repository: 'https://github.com/PerkOS-xyz/PerkOS-Desk-Research', release: 'v1.0.0' }))
    window.perkos.desks.picker = async () => ({ desks: [
      fromRepository,
      { ...fromRepository, id: 'archive', name: 'Archive', unavailable: 'No published release.' },
    ] })
    const picked = vi.fn()
    await act(async () => { root.render(<DeskPicker onPick={picked} onBlank={() => {}} onClose={() => {}} />) })
    const [archive, research] = container.querySelectorAll('.desk-card')
    expect(archive.querySelector('b').textContent).toBe('Archive')
    expect(archive.textContent).toContain('No published release.')
    expect(archive.disabled).toBe(true)
    await act(async () => { archive.click() })
    expect(picked).not.toHaveBeenCalled()
    expect(research.querySelector('b').textContent).toBe('Research')
    await act(async () => { research.click() })
    expect(picked).toHaveBeenCalledExactlyOnceWith('research')
  })

  const catalogueNames = ['Analytics', 'Design', 'Engineering', 'Finance', 'Operations', 'Research', 'Support']
  const openPicker = async (count) => {
    const desks = catalogueNames.slice(0, count).reverse().map(name => ({
      id: name.toLowerCase(), version: 1, tier: 'public', name, seats: 1,
      description: name === 'Support' ? 'Help customers with their accounts.' : 'Start with a team.',
    }))
    const getCatalogue = async () => ({ desks })
    await act(async () => { root.render(<DeskPicker getCatalogue={getCatalogue} onPick={() => {}} onBlank={() => {}} onClose={() => {}} />) })
  }
  const cardNames = () => [...container.querySelectorAll('.desk-card b')].map(each => each.textContent)

  it('shows six desks in name order without a search field', async () => {
    await openPicker(6)
    expect(container.querySelector('input')).toBeNull()
    expect(cardNames()).toEqual([...catalogueNames.slice(0, 6), 'Blank project'])
  })

  it('searches seven desks by name and description and always offers a blank project', async () => {
    await openPicker(7)
    expect(container.querySelector('label[for="desk-search"]').textContent).toBe('Search desks')
    expect(cardNames()).toEqual([...catalogueNames, 'Blank project'])
    await type('#desk-search', 'GINeer')
    expect(cardNames()).toEqual(['Engineering', 'Blank project'])
    await type('#desk-search', 'CUSTOMERS')
    expect(cardNames()).toEqual(['Support', 'Blank project'])
    await type('#desk-search', 'missing')
    expect(cardNames()).toEqual(['Blank project'])
    expect(container.querySelector('[role="status"]').textContent).toBe('No desk matches. Try another word, or start a blank project.')
    await type('#desk-search', '')
    expect(cardNames()).toEqual([...catalogueNames, 'Blank project'])
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('previews a desk theme without applying it to the window', async () => {
    const theme = { name: 'Cafe', scheme: 'dark', version: 1, tokens: { '--bg-rgb': '#23160e' } }
    window.perkos.desks.get = async () => readDesk({ ...desk, theme })
    const rootStyle = document.documentElement.getAttribute('style')
    await act(async () => { root.render(<DeskWizard deskId="development" org={{ id: 'o1', name: 'Cafe' }} bots={[sparky]} runtimes={runtimes} onCreated={() => {}} onClose={() => {}} />) })
    const preview = container.querySelector('[aria-label="Project theme preview"]')
    expect(preview.textContent).toContain('Cafe')
    expect(preview.querySelector('.theme-preview').style.getPropertyValue('--bg-rgb')).toBe('35, 22, 14')
    expect(document.documentElement.getAttribute('style')).toBe(rootStyle)
  })

  it('renders the validated screenshot palette in the theme preview', async () => {
    await act(async () => { root.render(<ShotDeskWizard />) })
    const preview = container.querySelector('[aria-label="Project theme preview"]')
    expect(preview.textContent).toContain('Midnight blue')
    expect(preview.querySelector('.theme-preview').style.getPropertyValue('--bg-rgb')).toBe('16, 23, 39')
  })

  it('walks from the folder to the last screen and makes nothing until Create', async () => {
    const created = vi.fn()
    await act(async () => { root.render(<DeskWizard deskId="development" org={{ id: 'o1', name: 'Two-Table Cafe' }} bots={[sparky]} runtimes={runtimes} onCreated={created} onClose={() => {}} />) })
    await act(async () => {})
    expect([...container.querySelectorAll('.desk-steps li')].map(each => each.textContent)).toEqual(['1The code', '2The project', '3The team', '4What the team may do', '5Look it over'])
    // No folder yet: the step says so and Next waits.
    expect(button('Next').disabled).toBe(true)
    expect(container.querySelector('.theme-preview')).toBeNull()
    expect(container.querySelector('.desk-problem').textContent).toBe('Choose the folder first.')
    await click('Choose folder')
    await act(async () => {})
    expect(container.querySelector('.desk-folder code').textContent).toBe('/Users/me/cafe')
    expect(container.querySelector('.desk-found').textContent).toContain('A git repository on GitHub: example/cafe-site.')
    // What the repository asks to run, and which of it needs more than Ask first.
    expect([...container.querySelectorAll('.desk-commands li')].map(each => each.querySelector('em').textContent)).toEqual(['Runs with Ask first', 'Runs with Ask first', 'Needs Full access'])
    expect(container.querySelector('.desk-commands').textContent).toContain('Each task reads them again from its own copy')
    await click('Next')

    // The name comes from the repository; the goal is the person's.
    expect(container.querySelector('#desk-name').value).toBe('cafe-site')
    expect(button('Next').disabled).toBe(true)
    await type('#desk-goal', 'Guests can book a table.')
    await click('Next')

    // The team: a new builder is proposed; the reviewer's seat is empty and offers only what can review.
    expect([...container.querySelectorAll('.desk-seat header b')].map(each => each.textContent)).toEqual(['Builder', 'Reviewer', 'Second builder'])
    expect([...container.querySelector('#seat-model-builder').options].map(option => option.textContent)).toEqual(['Default (m1)', 'Codex Model One', 'm2'])
    await type('select[aria-label="Who sits as Reviewer"]', 'new')
    expect([...container.querySelectorAll('#seat-runtime-reviewer option')].map(each => each.value)).toEqual(['codex', 'claude-code', 'ollama'])
    // Every new agent's instructions are shown, the reviewer's too: nothing a desk tells an agent goes unseen.
    expect(container.querySelector('#seat-instructions-reviewer').value).toBe('')
    await click('Next')

    // What the team may do: the app's own words, each at what a new project has. Seating a reviewer moved Review to it.
    expect([...container.querySelectorAll('.desk-power label')].map(each => each.textContent)).toEqual(['Access', 'Commands agents may run', 'Review', 'Who merges', 'After you approve', 'Stuck work', 'The board runs on its own'])
    expect(container.querySelector('#desk-power-project-access').value).toBe('ask')
    expect(container.querySelector('#desk-power-project-review').value).toBe('reviewer')
    expect(container.querySelector('#desk-power-project-merger').value).toBe('')
    expect(container.querySelector('#desk-power-project-mergeAfterApproval').value).toBe('ask')
    expect(container.querySelector('#desk-power-project-selfRepair').value).toBe('sparky')
    expect(container.querySelector('#desk-power-project-autoRun').value).toBe('default')
    expect(container.querySelector('.desk-power .hint').textContent).toBe('With Ask first these will not run: npm run e2e && ./deploy.sh')
    const disclosure = 'With Full access this agent can read any file of this user on this computer, your notes included.'
    const accessField = container.querySelector('#desk-power-project-access').closest('.desk-power')
    expect(accessField.textContent).not.toContain(disclosure)
    await type('#desk-power-project-access', 'full')
    expect(accessField.querySelector('.hint').textContent).toBe(disclosure)
    await type('#desk-power-project-access', 'ask')
    expect(accessField.textContent).not.toContain(disclosure)
    await click('Next')

    // The last screen says it all, and only now is anything made.
    expect(create).not.toHaveBeenCalled()
    expect(container.querySelector('.desk-summary').textContent).toContain('cafe-site, in Two-Table Cafe')
    expect(container.querySelector('.desk-makes').textContent).toBe('Creating makes 1 project and 2 new agents. No task starts: the board is empty until you add work.')
    // The second press of a hurried double press on Next lands here and makes nothing: the screen is there to be read.
    expect(button('Create project').disabled).toBe(true)
    await click('Create project')
    expect(create).not.toHaveBeenCalled()
    await read()
    expect(button('Create project').disabled).toBe(false)
    await click('Create project')
    await act(async () => {})
    expect(create).toHaveBeenCalledExactlyOnceWith({
      deskId: 'development', version: 1,
      orgId: 'o1',
      answers: {
        values: { folder: '/Users/me/cafe', name: 'cafe-site', goal: 'Guests can book a table.' },
        seats: { builder: { create: { name: 'Builder', runtime: 'codex' } }, reviewer: { create: { name: 'Reviewer', runtime: 'codex' } } },
        power: { 'project.review': 'reviewer' },
      },
    })
    expect(created).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p9' }))
  })

  it('shows the core\'s sentence when it refuses, and stays on the last screen', async () => {
    create.mockRejectedValueOnce(new Error('That folder does not exist.'))
    await act(async () => { root.render(<DeskWizard deskId="development" org={{ id: 'o1', name: 'Cafe' }} bots={[sparky, bot('ada')]} runtimes={runtimes} seed={{ name: 'Cafe site', goal: 'Guests can book a table.' }} onCreated={() => {}} onClose={() => {}} />) })
    await act(async () => {})
    await click('Choose folder')
    await act(async () => {})
    await click('Next')
    // What was talked through with Sparky is already answered, and the folder did not replace the name.
    expect(container.querySelector('#desk-name').value).toBe('Cafe site')
    expect(container.querySelector('#desk-goal').value).toBe('Guests can book a table.')
    await click('Next'); await click('Next'); await click('Next')
    await read()
    await click('Create project')
    await act(async () => {})
    expect(container.querySelector('.error-line').textContent).toBe('That folder does not exist.')
    expect(button('Create project').disabled).toBe(false)
  })

  const toTeam = async (props = {}) => {
    await act(async () => { root.render(<DeskWizard deskId="development" org={{ id: 'o1', name: 'Cafe' }} bots={[sparky]} runtimes={runtimes} seed={{ name: 'Cafe site', goal: 'Guests can book a table.' }} onCreated={() => {}} onClose={() => {}} {...props} />) })
    await act(async () => {})
    await click('Choose folder')
    await act(async () => {})
    await click('Next'); await click('Next')
  }

  it('previews the first task and retries confirmation with the same request', async () => {
    const created = vi.fn()
    const task = { id: 'task-1', projectId: 'p9', status: 'Backlog', dispatchState: 'held' }
    create.mockRejectedValueOnce(new Error('Connection was interrupted.'))
    create.mockRejectedValueOnce(new Error('These answers changed.'))
    create.mockResolvedValueOnce({ project: { id: 'p9' }, agents: [], firstTask: task })
    await toTeam({ onCreated: created })
    await click('Next'); await click('Next'); await read()
    const option = container.querySelector('[aria-label="First task"] input[type="checkbox"]')
    expect(option.checked).toBe(false)
    await act(async () => { option.click() })
    expect(button('Create project and task').disabled).toBe(true)
    expect(container.querySelector('#desk-first-task-objective').value).toBe('Guests can book a table.')
    expect(container.querySelector('[aria-label="First task"]').textContent).toContain('This computer')
    expect(container.querySelector('[aria-label="First task"]').textContent).toContain('Codex · m1')
    expect(container.querySelector('[aria-label="First task"]').textContent).toContain('Ask first')
    await type('#desk-first-task-name', 'Add a booking form')
    await type('#desk-first-task-acceptance', 'A visitor can book a table.')
    expect(container.querySelector('.desk-makes').textContent).toContain('waits in Backlog')
    await click('Create project and task')
    expect(container.querySelector('.error-line').textContent).toBe('Connection was interrupted.')
    expect(created).not.toHaveBeenCalled()
    await type('#desk-first-task-name', 'Edited booking form')
    await click('Create project and task')
    expect(create.mock.calls[1][0].firstTask.requestId).toBe(create.mock.calls[0][0].firstTask.requestId)
    expect(container.querySelector('.error-line').textContent).toBe('These answers changed.')
    await type('#desk-first-task-name', 'Add a booking form')
    await click('Create project and task')
    expect(create).toHaveBeenCalledTimes(3)
    expect(create.mock.calls[2][0]).toEqual(create.mock.calls[0][0])
    expect(create.mock.calls[0][0].firstTask).toMatchObject({ requestId: expect.any(String),
      name: 'Add a booking form', prompt: 'Guests can book a table.', acceptance: 'A visitor can book a table.' })
    expect(created).toHaveBeenCalledExactlyOnceWith({ id: 'p9' }, task)
  })

  it.each([
    { repo: false, access: 'ask', label: 'Ask first' },
    { repo: true, access: 'full', label: 'Full access' },
  ])('offers a first task for an imported Desk with $label', async ({ repo, access, label }) => {
    const imported = readDesk({
      ...supportDesk, id: 'inbox-response', name: 'Inbox Response',
      steps: [...supportDesk.steps, { id: 'access', title: 'Access', questions: [{ id: 'choose-access', kind: 'power', asks: 'project.access' }] }],
    })
    const deskId = 'local-import-' + 'a'.repeat(24)
    window.perkos.desks.pickFolder = async () => ({ ...look, repo, github: undefined, setup: undefined, checks: [] })
    await act(async () => root.render(<DeskWizard deskId={deskId} getDesk={async () => imported} org={{ id: 'o1', name: 'Receiving business' }}
      bots={[sparky]} runtimes={[runtime('codex', { tools: true, accessLevels: ['ask', 'full'] })]} onCreated={() => {}} onClose={() => {}} />))
    await click('Choose folder')
    await click('Next')
    await click('Next')
    if (access === 'full') await type('#desk-power-project-access', access)
    await click('Next')
    await read()
    const option = container.querySelector('[aria-label="First task"] input[type="checkbox"]')
    expect(option.checked).toBe(false)
    await act(async () => option.click())
    await type('#desk-first-task-name', 'Write the intake note')
    await type('#desk-first-task-objective', 'Write a next action in the working folder.')
    await type('#desk-first-task-acceptance', 'Cite the triage summary.')
    expect(container.querySelector('[aria-label="First task"]').textContent).toContain(label)
    expect(container.querySelector('.desk-makes').textContent).toContain('waits in Backlog')
    await click('Create project and task')
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deskId, firstTask: expect.objectContaining({ name: 'Write the intake note' }),
      answers: expect.objectContaining({ power: access === 'full' ? { 'project.access': 'full' } : {} }),
    }))
  })

  it('confirms the pinned Social Video release and the held Researcher task together', async () => {
    const created = vi.fn()
    const researcher = bot('lee', { name: 'Lee' })
    const goal = 'Find an angle for the shipped booking flow.'
    const held = { id: 'research', projectId: 'p9', status: 'Backlog', dispatchState: 'held', agentId: researcher.id }
    create.mockResolvedValueOnce({ project: { id: 'p9' }, agents: [researcher], firstTask: held })
    window.perkos.desks.get = vi.fn(async () => socialVideo)
    window.perkos.desks.pickFolder = async () => ({ folder: '/tmp/social-video-fixture', repo: false, changed: 0, checks: [] })
    await act(async () => root.render(<DeskWizard deskId={socialVideo.id} org={{ id: 'o1', name: 'Cafe' }}
      bots={[sparky, researcher]} runtimes={[runtime('codex', { tools: true })]} seed={{ name: 'Synthetic campaign', goal }}
      onCreated={created} onClose={() => {}} />))
    await click('Choose folder')
    await click('Next')
    expect(container.querySelector('select[aria-label="Who sits as Researcher"]').value).toBe('agent:lee')
    await click('Next')
    await read()
    expect(window.perkos.desks.get).toHaveBeenCalledExactlyOnceWith(socialVideo.id)
    expect(create).not.toHaveBeenCalled()

    const first = container.querySelector('[aria-label="First task"]')
    const option = first?.querySelector('input[type="checkbox"]')
    expect(option?.checked).toBe(false)
    await act(async () => option.click())
    expect(first.textContent).toContain('Lee · Researcher')
    expect(first.textContent).toContain('This computer')
    expect(first.textContent).toContain('Ask first')
    expect(container.querySelector('.desk-makes').textContent).toContain('waits in Backlog until you start it')
    await type('#desk-first-task-name', 'Research a new angle')
    await type('#desk-first-task-acceptance', 'Cite one shipped feature and one recent post.')
    await click('Create project and task')
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deskId: socialVideo.id, version: socialVideo.version, release: socialVideo.release, orgId: 'o1',
      answers: expect.objectContaining({ seats: expect.objectContaining({ researcher: { agentId: researcher.id } }) }),
      firstTask: { requestId: expect.any(String), name: 'Research a new angle', prompt: goal, acceptance: 'Cite one shipped feature and one recent post.' },
    }))
    expect(created).toHaveBeenCalledExactlyOnceWith({ id: 'p9' }, held)
  })

  it('previews the Theme designer and portable file before sending the setup to Sparky', async () => {
    const template = bundledDesks.find(desk => desk.id === 'theme-studio')
    const stage = vi.fn(async () => {})
    window.perkos.home = { stageDeskConfirmation: stage }
    window.perkos.desks.get = async () => template
    window.perkos.desks.pickFolder = async () => ({ folder: '/tmp/theme-fixture', repo: false, changed: 0, checks: [] })
    const goal = 'Make a neutral dark theme without a logo.'
    await act(async () => {
      root.render(<DeskWizard deskId={template.id} org={{ id: 'o1', name: 'Cafe' }} bots={[sparky]}
        runtimes={[runtime('codex', { tools: true }), runtime('ollama')]} seed={{ name: 'Synthetic theme', goal }}
        onCreated={() => {}} onStageConfirmation={() => {}} onClose={() => {}} />)
    })
    await click('Choose folder'); await click('Next'); await click('Next'); await click('Next'); await read()
    const first = container.querySelector('[aria-label="First task"]')
    await act(async () => { first.querySelector('input[type="checkbox"]').click() })
    expect(first.textContent).toContain('Theme designer')
    expect(first.textContent).toContain('Ask first')
    await type('#desk-first-task-name', 'Prepare the theme')
    const acceptance = 'Deliver a .perkos-theme.json with contrast results and board and chat previews.'
    await type('#desk-first-task-acceptance', acceptance)
    await click('Review with Sparky')
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deskId: template.id, orgId: 'o1', firstTask: { requestId: expect.any(String), name: 'Prepare the theme', prompt: goal, acceptance },
    }))
    expect(create).not.toHaveBeenCalled()
  })

  it('sends a first task reviewed with Sparky to chat without creating the project', async () => {
    const staged = vi.fn()
    const created = vi.fn()
    const prepare = vi.fn(async () => {})
    window.perkos.home = { stageDeskConfirmation: prepare }
    await toTeam({ onCreated: created, onStageConfirmation: staged })
    await click('Next'); await click('Next'); await read()
    await act(async () => { container.querySelector('[aria-label="First task"] input[type="checkbox"]').click() })
    await type('#desk-first-task-name', 'First task')
    await type('#desk-first-task-acceptance', 'A valid booking is accepted.')
    await click('Review with Sparky')
    expect(create).not.toHaveBeenCalled()
    expect(created).not.toHaveBeenCalled()
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deskId: 'development', orgId: 'o1', firstTask: {
        requestId: expect.any(String), name: 'First task', prompt: 'Guests can book a table.', acceptance: 'A valid booking is accepted.',
      },
    }))
    expect(staged).toHaveBeenCalledOnce()
  })

  it.each([
    { name: 'Support Triage', template: supportDesk, goal: 'Triage a synthetic report about a blank panel.' },
    { name: 'Operations Routine', template: operationsDesk, goal: 'Investigate the short daily export and write the research memo.' },
  ])('brings a $name objective from Sparky into the first-task review', async ({ template, goal }) => {
    const prepare = vi.fn(async () => {})
    window.perkos.home = { stageDeskConfirmation: prepare }
    window.perkos.desks.get = async () => template
    window.perkos.desks.pickFolder = async () => ({ folder: '/tmp/desk', repo: false, changed: 0, checks: [] })
    await act(async () => {
      root.render(<DeskWizard deskId={template.id} org={{ id: 'o1', name: 'Cafe' }} bots={[sparky]}
        runtimes={runtimes} seed={{ name: 'Synthetic Desk', goal }}
        onCreated={() => {}} onStageConfirmation={() => {}} onClose={() => {}} />)
    })
    await click('Choose folder')
    await click('Next')
    await click('Next')
    await read()
    await act(async () => { container.querySelector('[aria-label="First task"] input[type="checkbox"]').click() })
    expect(container.querySelector('#desk-first-task-objective').value).toBe(goal)
    await type('#desk-first-task-name', 'Review the test report')
    await type('#desk-first-task-acceptance', 'Record diagnosis and next action.')
    await click('Review with Sparky')
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deskId: template.id, firstTask: expect.objectContaining({ prompt: goal }),
    }))
    expect(create).not.toHaveBeenCalled()
  })

  it('shows a reviewer the desk proposes instructions for, and sends only what is shown', async () => {
    const told = { ...desk, seats: desk.seats.map(seat => (seat.id === 'reviewer' ? { ...seat, instructions: 'Read the whole diff before you answer.' } : seat)) }
    window.perkos.desks.get = async () => told
    await toTeam()
    await type('select[aria-label="Who sits as Reviewer"]', 'new')
    expect(container.querySelector('#seat-instructions-reviewer').value).toBe('Read the whole diff before you answer.')
    await type('#seat-instructions-reviewer', 'Be brief.')
    await click('Next'); await click('Next')
    await read()
    await click('Create project')
    await act(async () => {})
    expect(create.mock.calls[0][0].answers.seats.reviewer).toEqual({ create: { name: 'Reviewer', runtime: 'codex', instructions: 'Be brief.' } })
  })

  it('gives the merge back to the person when the seat chosen for it is emptied', async () => {
    await toTeam()
    await type('select[aria-label="Who sits as Second builder"]', 'new')
    await click('Next')
    await type('#desk-power-project-merger', 'second-builder')
    await click('Back')
    await type('select[aria-label="Who sits as Second builder"]', 'empty')
    await click('Next')
    // Nothing left chosen that nobody can do: the field says what is true and the step goes on.
    expect(container.querySelector('#desk-power-project-merger').value).toBe('')
    expect(button('Next').disabled).toBe(false)
  })

  it('keeps the person\'s own choice of who reviews when the reviewer\'s seat is filled again', async () => {
    await toTeam()
    await type('select[aria-label="Who sits as Reviewer"]', 'new')
    await click('Next')
    expect(container.querySelector('#desk-power-project-review').value).toBe('reviewer')
    await type('#desk-power-project-review', 'person')
    await click('Back')
    await type('select[aria-label="Who sits as Reviewer"]', 'empty')
    await type('select[aria-label="Who sits as Reviewer"]', 'new')
    await click('Next')
    expect(container.querySelector('#desk-power-project-review').value).toBe('person')
    // The other way too: having chosen the reviewer agent themselves, they get it back when the seat is filled again.
    await type('#desk-power-project-review', 'reviewer')
    await click('Back')
    await type('select[aria-label="Who sits as Reviewer"]', 'empty')
    await type('select[aria-label="Who sits as Reviewer"]', 'new')
    await click('Next')
    expect(container.querySelector('#desk-power-project-review').value).toBe('reviewer')
  })

  it('keeps the focus in the dialog from step to step, and brings it back when it falls out', async () => {
    await act(async () => { root.render(<DeskWizard deskId="development" org={{ id: 'o1', name: 'Cafe' }} bots={[sparky]} runtimes={runtimes} seed={{ name: 'Cafe site', goal: 'A goal.' }} onCreated={() => {}} onClose={() => {}} />) })
    await act(async () => {})
    await click('Choose folder')
    await act(async () => {})
    const dialog = container.querySelector('[role="dialog"]')
    for (const label of ['Next', 'Next', 'Next', 'Next']) {
      button(label).focus()
      await click(label)
      // The button that held the focus is gone with its step: the focus is not left on the page behind.
      expect(dialog.contains(document.activeElement), label).toBe(true)
    }
    // And if it does fall out, Tab does not walk the page behind: it comes back in.
    document.body.tabIndex = -1; document.body.focus()
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(tab) })
    expect(tab.defaultPrevented).toBe(true)
    expect(dialog.contains(document.activeElement)).toBe(true)
    document.body.removeAttribute('tabindex')
  })

  it('says so when a seated agent is no longer there, instead of showing someone else', async () => {
    const props = { deskId: 'development', org: { id: 'o1', name: 'Cafe' }, runtimes, seed: { name: 'Cafe site', goal: 'A goal.' }, onCreated: () => {}, onClose: () => {} }
    await act(async () => { root.render(<DeskWizard {...props} bots={[sparky, bot('ada')]} />) })
    await act(async () => {})
    await click('Choose folder')
    await act(async () => {})
    await act(async () => { root.render(<DeskWizard {...props} bots={[sparky]} />) })
    await click('Next'); await click('Next')
    const seat = container.querySelector('select[aria-label="Who sits as Builder"]')
    expect(seat.selectedOptions[0].textContent).toBe('No longer available')
    expect(button('Next').disabled).toBe(true)
    // Picking a new agent now changes the field, and the step goes on.
    await type('select[aria-label="Who sits as Builder"]', 'new')
    expect(button('Next').disabled).toBe(false)
  })

  it('takes the focus, closes on Escape and keeps Tab inside', async () => {
    const closed = vi.fn()
    const behind = document.createElement('button'); document.body.append(behind); behind.focus()
    await act(async () => { root.render(<DeskPicker onPick={() => {}} onBlank={() => {}} onClose={closed} />) })
    await act(async () => {})
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog.contains(document.activeElement)).toBe(true)
    // From the last stop Tab goes to the first, and back: never to the page behind.
    const stops = [...dialog.querySelectorAll('button')]
    stops.at(-1).focus()
    await act(async () => { stops.at(-1).dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
    expect(document.activeElement).toBe(stops[0])
    await act(async () => { stops[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })) })
    expect(document.activeElement).toBe(stops.at(-1))
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(closed).toHaveBeenCalledOnce()
    behind.remove()
  })
})
