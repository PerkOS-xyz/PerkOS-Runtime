/**
 * What the wizard of a desk knows without a window: the words of the questions that are the app's own, what each
 * starts at, who can sit where, what stops a step, and what the last screen says before anything is made.
 */
import type { Bot, RuntimeStatus } from './contract'
import type { Desk, DeskAnswers, DeskLook, DeskQuestion, DeskSeat, PowerAnswers, PowerTarget, SeatAnswer } from './desks'
import { DESK_CONTEXT_PREFIX, OPERATIONS_FOLDER_REQUIRED, OPERATIONS_ROUTINE_DESK_ID, THEME_STUDIO_DESK_ID, THEME_STUDIO_FOLDER_TOOLS_REQUIRED, isDeskImport, isPortableDesk } from './desks'
import { supportsReview } from './review'
import { modelName } from './model-choice'
import { ACCESS_LABEL, runtimeAccess, runtimeAccessNotice } from './setup'
import { sparkyOf } from './setup'
import { SUPPORT_TRIAGE_DESK_ID } from './support'

/** A question about what the team may do, in the app's own words: the same ones Project settings uses. */
export const POWER_WORDS: Readonly<Record<PowerTarget, { label: string; hint: string }>> = {
  'project.access': { label: 'Access', hint: 'Ask first limits commands. Full access allows any command on this computer.' },
  'project.allow': { label: 'Commands agents may run', hint: 'One plain command per line, such as npm run e2e. Each one may run with any arguments on every computer of the project.' },
  'project.review': { label: 'Review', hint: 'Choose who reviews completed tasks.' },
  'project.merger': { label: 'Who merges', hint: 'Choose an agent of the team, or merge yourself on GitHub.' },
  'project.mergeAfterApproval': { label: 'After you approve', hint: 'Automatic merging still follows your merge limits.' },
  'project.selfRepair': { label: 'Stuck work', hint: 'Choose whether Sparky moves stuck work or asks you first.' },
  'project.autoRun': { label: 'The board runs on its own', hint: 'Each computer\'s agents start ready tasks without you.' },
}

/** Who the person put in a seat while answering. */
export type SeatChoice =
  | { kind: 'empty' }
  | { kind: 'agent'; agentId: string }
  | { kind: 'new'; name: string; runtime: string; model: string; instructions: string; dailyTokens: number }

/** What the person chose for the team's power. */
export interface PowerChoices {
  access: 'ask' | 'full'
  /** One command per line, as typed. */
  allow: string
  review: 'person' | 'reviewer'
  /** The seat whose agent merges; empty for the person. */
  merger: string
  mergeAfterApproval: boolean
  selfRepair: boolean
  autoRun?: boolean | undefined
}

export interface WizardState {
  /** Written answers by question id; the folder's answer is its full path. */
  values: Record<string, string>
  /** What the app found in the chosen folder. */
  look?: DeskLook
  seats: Record<string, SeatChoice>
  power: PowerChoices
}

const isReviewer = (role: string): boolean => role.trim().toLowerCase() === 'reviewer'
const questionsOf = (desk: Desk): DeskQuestion[] => desk.steps.flatMap(step => step.questions)

/** @returns the runtime a new agent of a seat starts on: the first one that is ready and can do the seat's work. */
export function firstRuntime(seat: DeskSeat, runtimes: readonly RuntimeStatus[]): string {
  const able = runtimes.filter(runtime => !isReviewer(seat.role) || supportsReview(runtime.id))
  return (able.find(runtime => runtime.state === 'ready') ?? able[0])?.id ?? ''
}

/**
 * The agents that can take a seat: of this business or of none, never Sparky, and not one already seated elsewhere.
 * The reviewer's seat takes only an agent the app would give a review to: its role is reviewer and what it runs on can
 * review. Any other seat takes no reviewer: the app gives a reviewer no task to build.
 */
export function seatAcceptsProfile(seat: Pick<DeskSeat, 'role'>, bot: Pick<Bot, 'role' | 'runtime'>): boolean {
  return isReviewer(seat.role) ? isReviewer(bot.role) && supportsReview(bot.runtime) : !isReviewer(bot.role)
}

export function seatCandidates(seat: DeskSeat, bots: readonly Bot[], orgId: string, state: WizardState): Bot[] {
  const sparky = sparkyOf(bots)
  const taken = new Set(Object.entries(state.seats).flatMap(([id, choice]) => (id !== seat.id && choice.kind === 'agent' ? [choice.agentId] : [])))
  return bots.filter(bot => bot.id !== sparky?.id && (bot.orgId === undefined || bot.orgId === orgId) && !taken.has(bot.id) && seatAcceptsProfile(seat, bot))
}

/**
 * What the wizard starts with. These start at what a project made by hand has,
 * except who reviews, which starts at the person until someone sits in a reviewer's seat.
 * @param seed - a name and a goal already talked through, for example with Sparky.
 */
export function startState(desk: Desk, bots: readonly Bot[], runtimes: readonly RuntimeStatus[], orgId: string, seed: { name?: string; goal?: string } = {}): WizardState {
  const state: WizardState = { values: {}, seats: {}, power: { access: 'ask', allow: '', review: 'person', merger: '', mergeAfterApproval: false, selfRepair: true, ...(desk.columns === undefined ? {} : { autoRun: false }) } }
  for (const question of questionsOf(desk)) {
    if (question.kind !== 'text' && question.kind !== 'long-text') continue
    const seeded = question.fills === 'project.name' ? seed.name : question.fills === 'project.goal' ? seed.goal : undefined
    const value = seeded?.trim() || question.default
    if (value !== undefined && value !== '') state.values[question.id] = value
  }
  for (const seat of desk.seats) {
    // A seat that may stay empty is offered only to the business's own agents: an agent of no business is nobody's
    // to hand out, so it waits in the list until the person picks it.
    const able = seatCandidates(seat, bots, orgId, state)
    const existing = able.find(bot => bot.orgId === orgId) ?? (seat.optional === true ? undefined : able[0])
    state.seats[seat.id] = existing !== undefined
      ? { kind: 'agent', agentId: existing.id }
      : seat.optional === true ? { kind: 'empty' } : newAgent(seat, runtimes)
  }
  state.power.review = reviewerSeated(desk, state) ? 'reviewer' : 'person'
  return state
}

/** @returns a new agent for a seat, as the wizard first proposes it. */
export function newAgent(seat: DeskSeat, runtimes: readonly RuntimeStatus[]): SeatChoice {
  return { kind: 'new', name: seat.name, runtime: firstRuntime(seat, runtimes), model: '', instructions: seat.instructions ?? '', dailyTokens: 0 }
}

/** @returns whether someone sits in a reviewer's seat. */
export function reviewerSeated(desk: Desk, state: WizardState): boolean {
  return desk.seats.some(seat => isReviewer(seat.role) && state.seats[seat.id]?.kind !== 'empty' && state.seats[seat.id] !== undefined)
}

/**
 * Take what the app found in a folder: the folder's answer, and a name proposed from the repository where the desk
 * asks for one and the person has not typed their own.
 */
export function withLook(desk: Desk, state: WizardState, look: DeskLook, typedName: boolean): WizardState {
  const values = { ...state.values }
  for (const question of questionsOf(desk)) {
    if (question.kind === 'folder') values[question.id] = look.folder
    if ((question.kind === 'text' || question.kind === 'long-text') && question.from === 'repository-name' && !typedName) values[question.id] = (look.github?.split('/')[1] ?? look.name).slice(0, 120)
  }
  return { ...state, values, look }
}

/** What the app says about the folder as a repository, each line with what it means for the work. */
export function repositoryLines(look: DeskLook): Array<{ tone: 'ok' | 'warn'; text: string }> {
  if (!look.repo) return [{ tone: 'warn', text: 'This folder is not a git repository. Agents work straight in the folder, and approved work ends with no pull request.' }]
  return [
    look.github === undefined
      ? { tone: 'warn', text: 'A git repository with no origin on GitHub. Each task gets its own branch, and no pull request is opened.' }
      : { tone: 'ok', text: `A git repository on GitHub: ${look.github}. Each task gets its own branch and ends in a pull request.` },
    ...(look.branch === undefined ? [] : [{ tone: 'ok' as const, text: `The branch checked out now is ${look.branch}. Tasks start from the default branch of the repository on GitHub.` }]),
    ...(look.changed === 0 ? [] : [{ tone: 'warn' as const, text: `${look.changed} ${look.changed === 1 ? 'file has' : 'files have'} changes that are not committed. Tasks do not see them.` }]),
  ]
}

/** What stops the person on a step, as one sentence; nothing when the step is answered. */
export function stepProblem(desk: Desk, stepIndex: number, state: WizardState, bots: readonly Bot[], orgId: string): string | undefined {
  const step = desk.steps[stepIndex]
  if (step === undefined) return undefined
  for (const question of step.questions) {
    if (question.kind === 'folder' && (question.required === true) && state.look === undefined) return 'Choose the folder first.'
    if (question.kind === 'folder' && desk.id === SUPPORT_TRIAGE_DESK_ID && state.look?.repo) return 'Choose a support folder outside a Git repository.'
    if ((question.kind === 'text' || question.kind === 'long-text') && (question.required === true || question.fills === 'project.name') && (state.values[question.id] ?? '').trim() === '') return `Still to answer: ${question.label}`
    if (question.kind === 'seat') {
      const seat = desk.seats.find(each => each.id === question.seat)
      const choice = state.seats[question.seat]
      if (seat === undefined || choice === undefined) continue
      if (choice.kind === 'empty' && seat.optional !== true) return `${seat.name} needs an agent.`
      if (choice.kind === 'agent' && !seatCandidates(seat, bots, orgId, state).some(bot => bot.id === choice.agentId)) return `Choose who sits as ${seat.name} again.`
      if (choice.kind === 'new') {
        if (choice.name.trim() === '') return `${seat.name}: the new agent needs a name.`
        if (choice.name.trim().toLowerCase() === 'sparky') return `${seat.name}: Sparky already coordinates every project. Give the new agent another name.`
        if (choice.runtime === '') return `${seat.name}: choose what the new agent runs on.`
      }
    }
    if (question.kind === 'power' && question.asks === 'project.review' && state.power.review === 'reviewer' && !reviewerSeated(desk, state)) return 'Nobody sits in a reviewer\'s seat. Choose You to review, or go back and seat a reviewer.'
    if (question.kind === 'power' && question.asks === 'project.merger' && state.power.merger !== '' && (state.seats[state.power.merger] === undefined || state.seats[state.power.merger]?.kind === 'empty')) return 'The seat chosen to merge has nobody in it.'
  }
  return undefined
}

/** @returns the first step that still has a problem, if any: the last screen does not make a project past it. */
export function firstProblem(desk: Desk, state: WizardState, bots: readonly Bot[], orgId: string): { step: number; problem: string } | undefined {
  for (let step = 0; step < desk.steps.length; step++) {
    const problem = stepProblem(desk, step, state, bots, orgId)
    if (problem !== undefined) return { step, problem }
  }
  return undefined
}

/**
 * The answers as the core takes them. A setting about the team's power is sent only when the person moved it from
 * what a project made by hand has, so nothing is written that they did not choose.
 * @param atTheWindow - at this computer's own window; elsewhere who merges, merging after approval and stuck work are not sent.
 */
export function answersOf(desk: Desk, state: WizardState, atTheWindow: boolean): DeskAnswers {
  const asked = new Set(questionsOf(desk).flatMap(question => (question.kind === 'power' ? [question.asks] : [])))
  const seats: Record<string, SeatAnswer> = {}
  for (const seat of desk.seats) {
    const choice = state.seats[seat.id]
    if (choice === undefined || choice.kind === 'empty') continue
    seats[seat.id] = choice.kind === 'agent'
      ? { agentId: choice.agentId }
      : { create: { name: choice.name.trim(), runtime: choice.runtime, ...(choice.model === '' ? {} : { model: choice.model }), ...(choice.instructions.trim() === '' ? {} : { instructions: choice.instructions.trim() }), ...(choice.dailyTokens > 0 ? { dailyTokens: choice.dailyTokens } : {}) } }
  }
  const allow = state.power.allow.split('\n').map(line => line.trim()).filter(line => line !== '')
  const power: PowerAnswers = {
    ...(asked.has('project.access') && state.power.access === 'full' ? { 'project.access': 'full' as const } : {}),
    ...(asked.has('project.allow') && state.power.access === 'ask' && allow.length > 0 ? { 'project.allow': allow } : {}),
    ...(asked.has('project.review') ? { 'project.review': state.power.review } : {}),
    ...(asked.has('project.autoRun') && state.power.autoRun !== undefined ? { 'project.autoRun': state.power.autoRun } : {}),
    ...(atTheWindow && asked.has('project.merger') && state.power.merger !== '' ? { 'project.merger': { seat: state.power.merger } } : {}),
    ...(atTheWindow && asked.has('project.mergeAfterApproval') && state.power.mergeAfterApproval ? { 'project.mergeAfterApproval': true } : {}),
    ...(atTheWindow && asked.has('project.selfRepair') && !state.power.selfRepair ? { 'project.selfRepair': false } : {}),
  }
  const values = Object.fromEntries(Object.entries(state.values).filter(([, value]) => value.trim() !== ''))
  return { values, seats, power }
}

/** An optional first task the person confirms with a supported Desk. */
export interface DeskFirstTask {
  requestId: string
  name: string
  prompt: string
  acceptance: string
}

export const DESK_SETUP_PROPOSAL_PREFIX = 'desk-setup-'

export type DeskSetupOutcome = { projectId: string; orgId: string; taskId: string }

export const DESK_FIRST_TASK_LIMITS = { name: 120, prompt: 8000, acceptance: 4000 } as const

/** First tasks go to the designated builder seat of a supported Desk. */
export const PORTABLE_FIRST_TASK_TOOLS_REQUIRED = 'Choose a runtime that can work in the imported Desk’s folder.'
export const SOCIAL_VIDEO_FOLDER_TOOLS_REQUIRED = 'Choose a runtime that can work in the Social Video folder.'

export function isPublishedSocialVideo(desk: Desk, previewId = desk.id): boolean {
  return previewId === desk.id && desk.id === 'social-video' && desk.tier === 'public'
    && desk.repository === 'https://github.com/PerkOS-xyz/PerkOS-Desk-Social-Video'
    && typeof desk.release === 'object'
}

export function firstTaskSeat(desk: Desk, previewId?: string): DeskSeat | undefined {
  if (desk.columns !== undefined) return undefined
  if (isPublishedSocialVideo(desk, previewId)) {
    return desk.seats.find(seat => seat.id === 'researcher' && seat.role.trim().toLowerCase() === 'builder'
      && seat.optional !== true && !seat.uses?.length)
  }
  const theme = desk.id === THEME_STUDIO_DESK_ID
  const seatId = desk.id === 'development' ? 'builder' : desk.id === SUPPORT_TRIAGE_DESK_ID ? 'triage'
    : desk.id === OPERATIONS_ROUTINE_DESK_ID ? 'investigate' : theme ? 'designer' : undefined
  if (seatId !== undefined) {
    return desk.seats.find(seat => seat.id === seatId && seat.role.trim().toLowerCase() === 'builder' && (!theme || seat.optional !== true))
  }
  if (previewId === undefined || !isDeskImport(previewId) || !isPortableDesk(desk)
    || !questionsOf(desk).some(question => question.kind === 'folder' && question.fills === 'project.folder')) return undefined
  const builders = desk.seats.filter(seat => seat.optional !== true && seat.role.trim().toLowerCase() === 'builder')
  return builders.length === 1 ? builders[0] : undefined
}

export function firstTaskPreview(desk: Desk, state: WizardState, bots: readonly Bot[], runtimes: readonly RuntimeStatus[], previewId?: string): {
  lines: SummaryLine[]; problem?: string; notice?: string
} {
  const seat = firstTaskSeat(desk, previewId)
  const portable = seat !== undefined && firstTaskSeat(desk) === undefined
  const choice = seat === undefined ? undefined : state.seats[seat.id]
  const agent = choice?.kind === 'new' ? choice : choice?.kind === 'agent' ? bots.find(bot => bot.id === choice.agentId) : undefined
  const theme = desk.id === THEME_STUDIO_DESK_ID
  const socialVideo = isPublishedSocialVideo(desk, previewId)
  if (!agent || !seat || ((theme || portable || socialVideo) && 'role' in agent && (agent.role.trim().toLowerCase() !== 'builder' || agent.id === sparkyOf(bots)?.id))) {
    return { lines: [], problem: 'Choose the builder in the team step.' }
  }
  const runtime = runtimes.find(each => each.id === agent.runtime)
  const power = answersOf(desk, state, true).power
  const access = power['project.access'] ?? 'ask'
  const incompatible = runtimeAccessNotice(runtime?.label ?? agent.runtime, runtimeAccess(agent.runtime, runtime?.accessLevels), access)
  const allowed = power['project.allow']
  const folderProblem = runtime?.tools === true ? undefined
    : socialVideo ? SOCIAL_VIDEO_FOLDER_TOOLS_REQUIRED
      : portable ? PORTABLE_FIRST_TASK_TOOLS_REQUIRED
        : theme && runtime !== undefined ? THEME_STUDIO_FOLDER_TOOLS_REQUIRED : undefined
  const problem = state.look === undefined ? 'Choose the working folder first.'
    : desk.id === OPERATIONS_ROUTINE_DESK_ID && state.look.repo ? OPERATIONS_FOLDER_REQUIRED
      : incompatible ?? folderProblem
  return {
    lines: [
      { label: 'Builder', value: agent.name.trim() + ' · ' + seat.name },
      { label: 'Computer', value: 'This computer' },
      { label: agent.model === '' ? 'Advertised default' : 'Requested model', value: modelName(runtime, agent.runtime, agent.model) },
      { label: 'Access', value: ACCESS_LABEL[access] },
      ...(allowed?.length ? [{ label: 'Allowed commands', value: allowed.join(', ') }] : []),
      ...(seat.uses?.length ? [{ label: 'Required capabilities', value: seat.uses.join(', ') }] : []),
    ],
    ...(problem === undefined ? {} : { problem }),
    ...(runtime?.state !== 'ready' ? { notice: runtime?.detail ?? 'Check the builder’s runtime before starting this task.' } : {}),
  }
}

/** One line of the last screen: what will be true, and whether the person moved it from where it started. */
export interface SummaryLine {
  label: string
  value: string
  /** The person chose something that gives the team more reach than a project made by hand has. */
  more?: boolean
}

/** What the last screen says before anything is made, in the order the person answered it. */
export function summary(desk: Desk, state: WizardState, bots: readonly Bot[], runtimes: readonly RuntimeStatus[], business: string): { project: SummaryLine[]; team: SummaryLine[]; reach: SummaryLine[]; makes: string; warnings: string[] } {
  const asked = questionsOf(desk)
  const answer = (target: string): string => { const question = asked.find(each => (each.kind === 'text' || each.kind === 'long-text' || each.kind === 'folder') && each.fills === target); return question === undefined ? '' : state.values[question.id] ?? '' }
  const runtimeLabel = (id: string): string => runtimes.find(runtime => runtime.id === id)?.label ?? id
  const seatName = (id: string): string => { const choice = state.seats[id]; return choice?.kind === 'agent' ? bots.find(bot => bot.id === choice.agentId)?.name ?? 'An agent' : choice?.kind === 'new' ? choice.name.trim() : '' }
  const project: SummaryLine[] = [
    { label: 'Project', value: `${answer('project.name')}, in ${business}` },
    ...(answer('project.goal') === '' ? [] : [{ label: 'Goal', value: answer('project.goal') }]),
    ...(typeof desk.release === 'object' ? [{ label: 'Release', value: desk.release.tag }] : []),
    ...asked.flatMap(question => {
      const value = state.values[question.id]
      return (question.kind === 'text' || question.kind === 'long-text') && question.fills.startsWith(DESK_CONTEXT_PREFIX) && value
        ? [{ label: question.label, value }] : []
    }),
    ...(state.look === undefined ? [] : [{ label: 'Folder', value: `${state.look.folder} on this computer` }]),
    ...(state.look === undefined ? [] : [{ label: 'Repository', value: !state.look.repo ? 'Not a git repository: no branches and no pull requests' : state.look.github === undefined ? 'A git repository with no origin on GitHub: no pull requests' : `${state.look.github} on GitHub` }]),
  ]
  const team: SummaryLine[] = desk.seats.map(seat => {
    const choice = state.seats[seat.id]
    if (choice === undefined || choice.kind === 'empty') return { label: seat.name, value: 'Nobody' }
    if (choice.kind === 'agent') { const bot = bots.find(each => each.id === choice.agentId); return { label: seat.name, value: `${bot?.name ?? 'An agent'}, already here, on ${runtimeLabel(bot?.runtime ?? '')}` } }
    return { label: seat.name, value: `${choice.name.trim()}, a new agent on ${runtimeLabel(choice.runtime)}${choice.dailyTokens > 0 ? `, up to ${choice.dailyTokens.toLocaleString('en-US')} tokens a day` : ', with no daily limit'}` }
  })
  const power = state.power
  const has = (target: PowerTarget): boolean => asked.some(question => question.kind === 'power' && question.asks === target)
  const allow = power.allow.split('\n').map(line => line.trim()).filter(line => line !== '')
  const reach: SummaryLine[] = [
    ...(has('project.access') ? [{ label: POWER_WORDS['project.access'].label, value: power.access === 'full' ? 'Full access: any command on this computer' : 'Ask first', ...(power.access === 'full' ? { more: true } : {}) }] : []),
    ...(has('project.allow') && power.access === 'ask' && allow.length > 0 ? [{ label: POWER_WORDS['project.allow'].label, value: allow.join(', '), more: true }] : []),
    ...(has('project.review') ? [{ label: POWER_WORDS['project.review'].label, value: power.review === 'reviewer' ? 'A reviewer agent' : 'You' }] : []),
    ...(has('project.merger') ? [{ label: POWER_WORDS['project.merger'].label, value: power.merger === '' ? 'You, on GitHub' : seatName(power.merger), ...(power.merger === '' ? {} : { more: true }) }] : []),
    ...(has('project.mergeAfterApproval') ? [{ label: POWER_WORDS['project.mergeAfterApproval'].label, value: power.mergeAfterApproval ? 'Merge on its own' : 'Ask me to merge', ...(power.mergeAfterApproval ? { more: true } : {}) }] : []),
    ...(has('project.selfRepair') ? [{ label: POWER_WORDS['project.selfRepair'].label, value: power.selfRepair ? 'Sparky moves it' : 'Ask me' }] : []),
    ...(has('project.autoRun') ? [{ label: POWER_WORDS['project.autoRun'].label, value: power.autoRun === undefined ? 'Yes if the project starts with an eligible builder' : power.autoRun ? 'Yes' : 'No', ...(power.autoRun ? { more: true } : {}) }] : []),
  ]
  const made = Object.values(state.seats).filter(choice => choice.kind === 'new').length
  const warnings = [
    ...(state.look === undefined ? [] : repositoryLines(state.look).filter(line => line.tone === 'warn').map(line => line.text)),
    ...(state.look !== undefined && power.access === 'ask' ? [...(state.look.setup !== undefined && !state.look.setup.runsInAskFirst ? [state.look.setup] : []), ...state.look.checks.filter(check => !check.runsInAskFirst)].map(command => `With Ask first this will not run: ${command.command}`) : []),
    ...(state.look !== undefined && state.look.repo && state.look.checks.length === 0 ? ['No checks were found in this repository. Without one, approved work waits for you to merge it.'] : []),
    ...(power.review === 'person' && reviewerSeated(desk, state) ? ['A reviewer is seated, and you chose to review yourself: the reviewer will not be asked.'] : []),
    ...Object.entries(state.seats).flatMap(([, choice]) => (choice.kind === 'new' && runtimes.find(runtime => runtime.id === choice.runtime)?.state !== 'ready' ? [`${choice.name.trim()} runs on ${runtimeLabel(choice.runtime)}, which is not ready yet.`] : [])),
  ]
  return { project, team, reach, makes: `Creating makes 1 project${made === 0 ? '' : ` and ${made} new ${made === 1 ? 'agent' : 'agents'}`}. No task starts: the board is empty until you add work.`, warnings }
}
