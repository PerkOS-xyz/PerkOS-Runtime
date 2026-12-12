/**
 * A desk: the template a person picks when a project starts. It is one JSON file, data and never code. It names
 * the seats of a team and the questions the person answers, and each answer lands only where this file allows.
 *
 * A desk file can come from anywhere (shipped with the app, imported, published by someone else), and what it
 * says ends up in front of agents that hold tools. So the rules here are the gate:
 * - an answer fills one target from a closed list this app owns; a desk never names a call, a command or a path;
 * - a question that gives the team power (reach, commands, review, merging, running on its own) is asked in the
 *   app's own words with today's value marked: a desk only says which of them it asks, never how, and never an
 *   answer;
 * - nothing in a desk is hidden from the person: a seat's instructions are shown before anything is made, and
 *   text that cannot be seen is refused.
 */
import { validateTheme } from '../renderer/public/theme-palette.js'
import type { PortableThemeFile } from './themes'
import { readThemeTemplate } from './theme-template-file'
import { parsePluginsLock, PLUGIN_CATALOGUE_SOURCE } from './plugin-api'
import { hasUnseen, withoutUnseen } from './unseen'

/** The format used by the public catalogue envelope and descriptors without workflow columns. */
export const MAX_PORTABLE_DESK_BYTES = 256 * 1024
export const DESK_FORMAT = 1
export const OPERATIONS_ROUTINE_DESK_ID = 'operations-routine'
export const THEME_STUDIO_DESK_ID = 'theme-studio'
export const THEME_STUDIO_FOLDER_TOOLS_REQUIRED = 'Choose a runtime that can work in the Theme Studio folder.'
export const OPERATIONS_FOLDER_REQUIRED = 'Choose an Operations folder outside a Git repository.'
/** The descriptor format introduced for workflow columns. */
export const DESK_COLUMNS_FORMAT = 2

/** Who can reach a desk. The app never switches a feature off by tier: a tier only says where a desk comes from. */
export const DESK_TIERS = ['public', 'account', 'member'] as const
export type DeskTier = typeof DESK_TIERS[number]

export interface DeskUpdatePreview {
  name: string
  from: number
  to: number
  description: string
  changes: Array<'Desk name' | 'Description' | 'Home cards' | 'Sparky greeting and groups'>
}

export interface DeskExportOptions {
  includeInstructions?: boolean
  asUpdate?: boolean
}

export interface DeskExportPreview {
  name: string
  json: string
  sha256: string
}

/** What a written answer may fill. */
export const TEXT_TARGETS = ['project.name', 'project.goal'] as const
export type TextTarget = typeof TEXT_TARGETS[number]
export const DESK_CONTEXT_PREFIX = 'project.context.'
type DeskContextTarget = `${typeof DESK_CONTEXT_PREFIX}${string}`

/** The settings that give a team power. A desk may ask about them; the words and the answer are never its own. */
export const POWER_TARGETS = ['project.access', 'project.allow', 'project.review', 'project.merger', 'project.mergeAfterApproval', 'project.selfRepair', 'project.autoRun'] as const
export type PowerTarget = typeof POWER_TARGETS[number]

/** What the app reads from the chosen folder and shows for the person to confirm. */
export const DESK_DETECTORS = ['repository', 'checks'] as const
export type DeskDetector = typeof DESK_DETECTORS[number]

export interface DeskSeat {
  id: string
  /** The role its agent carries, such as `builder`. Only `reviewer` changes what the app does. */
  role: string
  /** How the seat reads in the wizard, and the name proposed for a new agent. */
  name: string
  /** The person may leave it empty. */
  optional?: boolean
  /** Proposed for a new agent only, shown whole and editable before it is made. */
  instructions?: string
  uses?: string[]
}

export type DeskQuestion =
  | { id: string; kind: 'text' | 'long-text'; fills: TextTarget | DeskContextTarget; label: string; help?: string; required?: boolean; default?: string; from?: 'repository-name' }
  | { id: string; kind: 'folder'; fills: 'project.folder'; label: string; help?: string; required?: boolean }
  | { id: string; kind: 'detected'; shows: DeskDetector }
  | { id: string; kind: 'seat'; seat: string }
  | { id: string; kind: 'power'; asks: PowerTarget }

export interface DeskStep {
  id: string
  title: string
  questions: DeskQuestion[]
}

/**
 * The kinds of decisions a project's Sparky chat groups the waiting work into, in the order it shows them. The app
 * owns the list and every word about it: a desk only says which of them its kind of work has.
 */
export const SPARKY_GROUPS = ['look', 'decide', 'conflicts', 'too-large', 'rounds', 'checks', 'cancelled', 'waiting', 'running'] as const
export type SparkyGroup = typeof SPARKY_GROUPS[number]

/** What a project's Sparky chat opens with when its desk says nothing. */
export const SPARKY_GREETING = 'I watch this project for you. Ask me anything, or press Status to see what needs you.'

/**
 * A desk's say over its projects' Sparky chat: data only. A greeting to show and which groups of decisions its kind
 * of work has (a research desk has no pull requests, so it never shows conflicts or merges). It never carries
 * instructions, tools or power: the greeting is shown to the person and never told to a model.
 */
export interface DeskSparky {
  /** One plain line the chat opens with. */
  greeting?: string
  /** The groups this desk's work can need; every group when absent. "Decide" always shows what fits nowhere else. */
  groups?: SparkyGroup[]
}

/** Optional Home cards. Needs you and project rings are part of every Home. */
export const HOME_COMPONENTS = ['flow', 'problems', 'load', 'open-tasks-by-computer', 'open-tasks', 'pull-requests', 'merges'] as const
export type HomeComponent = typeof HOME_COMPONENTS[number]

export function repositoryComponent(component: HomeComponent): boolean {
  return component === 'pull-requests' || component === 'merges'
}

function readHome(value: unknown): HomeComponent[] {
  if (!Array.isArray(value) || value.length > HOME_COMPONENTS.length) return fail('home', 'must list the cards to show.')
  const cards = value.map((card, index) => oneOf(card, HOME_COMPONENTS, `home[${index}]`, 'The card'))
  if (new Set(cards).size !== cards.length) return fail('home', 'lists a card twice.')
  return cards
}

const WORKFLOW_STAGES = ['plan', 'build', 'review', 'approve', 'done'] as const

export type DeskColumn = { id: string; label: string } & (
  | { kind: 'plan' | 'build' | 'review'; seat: string }
  | { kind: 'approve' | 'done'; seat?: never }
)

export interface DeskRelease {
  tag: string
  commit: string
}

export interface Desk {
  id: string
  /** The format of the file: can this app read it. */
  format: number
  /** The desk's own version: which of two copies is newer. */
  version: number
  tier: DeskTier
  name: string
  description: string
  seats: DeskSeat[]
  steps: DeskStep[]
  /** Ordered workflow stages. When absent, projects use the default board. */
  columns?: DeskColumn[]
  /** The project's Sparky chat; the default greeting and every group when absent. */
  sparky?: DeskSparky
  home?: HomeComponent[]
  theme?: PortableThemeFile
  /** The exact plugins.lock text published with this descriptor. */
  pluginsLock?: string
  repository?: string
  /** A catalogue tag hint or the exact release read from the repository. */
  release?: string | DeskRelease
}

/** How a desk shows in a list, before it is opened. */
export type DeskCard = Pick<Desk, 'id' | 'version' | 'tier' | 'name' | 'description'> & { seats: number; unavailable?: string }

export interface DeskPickerCatalogue {
  desks: DeskCard[]
  offlineSince?: number
}

export interface DeskActivationSummary {
  deskId: string
  version: number
  /** Desks with a complete first-task receipt. Denominator for activation. */
  created: number
  /** The first task was accepted after a build delivered work. Denominator for repetition. */
  activated: number
  /** A later, distinct task created by a person was also accepted. */
  repeated: number
}

/** The version and descriptor a project was created with. */
export interface DeskOrigin {
  id: string
  version: number
  name: string
  descriptor?: Desk
}

const ID = /^[a-z][a-z0-9-]{0,39}$/
export const DESK_REPOSITORY = /^https:\/\/github\.com\/(PerkOS-xyz\/PerkOS-Desk-[a-zA-Z0-9_.-]+)$/
export const DESK_RELEASE_TAG = /^v(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/
const LIMITS = { name: 60, description: 300, title: 60, label: 160, help: 300, role: 40, instructions: 8000, projectName: 120, projectGoal: 1000, greeting: 160 } as const
const MOST = { seats: 8, steps: 6, questions: 10 } as const

/** Thrown with a sentence the person can read, naming the place in the file. */
export class DeskError extends Error {}

const fail = (where: string, what: string): never => { throw new DeskError(`${where}: ${what}`) }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function text(value: unknown, where: string, most: number, options: { empty?: boolean; lines?: boolean } = {}): string {
  if (typeof value !== 'string') return fail(where, 'must be text.')
  // Before trimming: a mark at either end is as unseen as one in the middle.
  if (hasUnseen(value)) return fail(where, 'holds characters that cannot be seen.')
  const clean = value.trim()
  if (clean === '' && options.empty !== true) return fail(where, 'cannot be empty.')
  if (clean.length > most) return fail(where, `is longer than ${most} characters.`)
  if (options.lines !== true && /[\r\n]/.test(clean)) return fail(where, 'must be one line.')
  // Words after a long blank stretch sit below what a box shows: as hidden as a character that cannot be seen.
  if (/(\r?\n[ \t]*){4,}/.test(clean) || /[^\S\r\n]{40,}/.test(clean)) return fail(where, 'holds a long blank stretch that pushes text out of sight.')
  return clean
}

function id(value: unknown, where: string): string {
  if (typeof value !== 'string' || !ID.test(value)) return fail(where, 'must be lower case letters, digits and dashes, starting with a letter, at most 40.')
  return value
}

function whole(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000) return fail(where, 'must be a whole number, 1 or more.')
  return value
}

function oneOf<T extends string>(value: unknown, known: readonly T[], where: string, what: string): T {
  // Only text is quoted back: anything else in a file may not even turn into text.
  if (typeof value !== 'string') return fail(where, `${what} must be text.`)
  if (!known.includes(value as T)) return fail(where, `${what} "${value.slice(0, 40)}" is not one this app knows.`)
  return value as T
}

/** A question's own fields and nothing else: a desk cannot slip a field past the rule for its kind. */
function only(record: Record<string, unknown>, allowed: readonly string[], where: string, why: string): void {
  const extra = Object.keys(record).find(key => !allowed.includes(key))
  if (extra !== undefined) fail(`${where}.${extra}`, why)
}

function readSeat(value: unknown, where: string): DeskSeat {
  if (!isRecord(value)) return fail(where, 'must be a seat.')
  const uses = value['uses']
  if (uses !== undefined && (!Array.isArray(uses) || uses.length > 64 ||
    uses.some(use => typeof use !== 'string' || !/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(use) || use.length > 120) ||
    new Set(uses).size !== uses.length)) return fail(`${where}.uses`, 'must list unique capability IDs.')
  const name = text(value['name'], `${where}.name`, LIMITS.name)
  // Sparky coordinates every project and is found by its name: no seat takes that name.
  if (name.toLowerCase() === 'sparky') return fail(`${where}.name`, 'cannot be Sparky, who already coordinates every project.')
  return {
    id: id(value['id'], `${where}.id`),
    role: text(value['role'], `${where}.role`, LIMITS.role),
    name,
    ...(Array.isArray(uses) ? { uses: uses as string[] } : {}),
    ...(value['optional'] === undefined ? {} : { optional: value['optional'] === true }),
    ...(value['instructions'] === undefined ? {} : { instructions: text(value['instructions'], `${where}.instructions`, LIMITS.instructions, { lines: true }) }),
  }
}

function readColumns(value: unknown, seats: readonly DeskSeat[]): DeskColumn[] {
  if (!Array.isArray(value) || (value.length !== 4 && value.length !== 5)) {
    return fail('columns', 'must list Build, Review, Approve and Done, with optional Plan first.')
  }
  const stages = value.length === 5 ? WORKFLOW_STAGES : WORKFLOW_STAGES.slice(1)
  const ids = new Set<string>()
  const labels = new Set<string>()
  const columns = Array.from(value, (entry: unknown, index): DeskColumn => {
    const where = `columns[${index}]`
    if (!isRecord(entry)) return fail(where, 'must be a column.')
    const kind = oneOf(entry['kind'], WORKFLOW_STAGES, `${where}.kind`, 'The stage')
    if (kind !== stages[index]) return fail(`${where}.kind`, `expected "${stages[index]}" in this position.`)
    const columnId = id(entry['id'], `${where}.id`)
    const label = text(entry['label'], `${where}.label`, LIMITS.label)
    if (ids.has(columnId)) return fail(`${where}.id`, `"${columnId}" is listed twice.`)
    if (labels.has(label.toLowerCase())) return fail(`${where}.label`, `"${label}" is listed twice.`)
    ids.add(columnId)
    labels.add(label.toLowerCase())
    if (kind === 'approve' || kind === 'done') {
      only(entry, ['id', 'label', 'kind'], where, 'this stage has a fixed owner.')
      return { id: columnId, label, kind }
    }
    only(entry, ['id', 'label', 'kind', 'seat'], where, 'a column only describes its stage and owner.')
    const seat = id(entry['seat'], `${where}.seat`)
    const owner = seats.find(each => each.id === seat)
    if (owner === undefined) return fail(`${where}.seat`, `there is no seat "${seat}" in this desk.`)
    if (owner.optional === true) return fail(`${where}.seat`, `"${seat}" must be a required seat.`)
    if (kind === 'review' && owner.role !== 'reviewer') return fail(`${where}.seat`, 'must have the reviewer role.')
    return { id: columnId, label, kind, seat }
  })
  if (columns.find(column => column.kind === 'build')?.seat === columns.find(column => column.kind === 'review')?.seat) {
    return fail('columns', 'Build and Review must use different seats.')
  }
  return columns
}

function readQuestion(value: unknown, where: string, seats: readonly DeskSeat[], releaseDeskId?: string): DeskQuestion {
  if (!isRecord(value)) return fail(where, 'must be a question.')
  const questionId = id(value['id'], `${where}.id`)
  const kind = oneOf(value['kind'], ['text', 'long-text', 'folder', 'detected', 'seat', 'power'] as const, `${where}.kind`, 'The kind of question')
  if (kind === 'power') {
    // The words and the answer of these are the app's: a desk says only which one it asks.
    only(value, ['id', 'kind', 'asks'], where, 'a desk cannot word or answer a question about what the team may do. The app asks it in its own words.')
    return { id: questionId, kind, asks: oneOf(value['asks'], POWER_TARGETS, `${where}.asks`, 'The setting') }
  }
  if (kind === 'detected') {
    only(value, ['id', 'kind', 'shows'], where, 'a question that shows what the app found takes nothing else.')
    return { id: questionId, kind, shows: oneOf(value['shows'], DESK_DETECTORS, `${where}.shows`, 'What to show') }
  }
  if (kind === 'seat') {
    only(value, ['id', 'kind', 'seat'], where, 'a seat question names its seat and nothing else.')
    const seat = id(value['seat'], `${where}.seat`)
    if (!seats.some(each => each.id === seat)) return fail(`${where}.seat`, `there is no seat "${seat}" in this desk.`)
    return { id: questionId, kind, seat }
  }
  const label = text(value['label'], `${where}.label`, LIMITS.label)
  const shared = {
    id: questionId,
    label,
    ...(value['help'] === undefined ? {} : { help: text(value['help'], `${where}.help`, LIMITS.help) }),
    ...(value['required'] === undefined ? {} : { required: value['required'] === true }),
  }
  if (kind === 'folder') {
    // A folder is chosen by the person at the computer: a desk never names a path.
    only(value, ['id', 'kind', 'fills', 'label', 'help', 'required'], where, 'a desk cannot name a folder or say more about a folder question than its words.')
    if (value['fills'] !== 'project.folder') return fail(`${where}.fills`, 'a folder question fills the project\'s folder.')
    return { ...shared, kind, fills: 'project.folder' }
  }
  only(value, ['id', 'kind', 'fills', 'label', 'help', 'required', 'default', 'from'], where, 'is not something a written question takes.')
  const target = value['fills']
  // Previously installed releases used their desk ID as the namespace for setup answers.
  const context = releaseDeskId === undefined || typeof target !== 'string' ? undefined
    : target.startsWith(DESK_CONTEXT_PREFIX) ? target.slice(DESK_CONTEXT_PREFIX.length)
      : target.startsWith(`${releaseDeskId}.`) ? target.slice(releaseDeskId.length + 1) : undefined
  const fills = context !== undefined && ID.test(context) ? `${DESK_CONTEXT_PREFIX}${context}` as const
    : oneOf(target, TEXT_TARGETS, `${where}.fills`, 'What the answer fills')
  if (value['from'] !== undefined && (value['from'] !== 'repository-name' || fills !== 'project.name')) return fail(`${where}.from`, 'only the project\'s name can be proposed from the repository\'s name.')
  return {
    ...shared,
    kind,
    fills,
    ...(value['default'] === undefined ? {} : { default: text(value['default'], `${where}.default`, fills === 'project.name' ? LIMITS.projectName : LIMITS.projectGoal, { lines: fills === 'project.goal' }) }),
    ...(value['from'] === undefined ? {} : { from: 'repository-name' as const }),
  }
}

/**
 * A desk's Sparky section: a greeting and group names from the app's own list, and nothing else. Anything more in
 * it (instructions, tools, a setting) is refused whole, since a desk may come from another person.
 */
function readSparky(value: unknown): DeskSparky {
  const where = 'sparky'
  if (!isRecord(value)) return fail(where, 'must be an object with a greeting and the groups of decisions.')
  only(value, ['greeting', 'groups'], where, 'a desk says only how Sparky greets and which decisions its work has. It cannot give Sparky instructions, tools or settings.')
  const sparky: DeskSparky = {}
  if (value['greeting'] !== undefined) sparky.greeting = text(value['greeting'], `${where}.greeting`, LIMITS.greeting)
  if (value['groups'] !== undefined) {
    const groups: unknown = value['groups']
    if (!Array.isArray(groups) || groups.length === 0 || groups.length > SPARKY_GROUPS.length) return fail(`${where}.groups`, `lists 1 to ${SPARKY_GROUPS.length} groups of decisions.`)
    const read = groups.map((group, index) => oneOf(group, SPARKY_GROUPS, `${where}.groups[${index}]`, 'The group'))
    const twice = read.find((group, index) => read.indexOf(group) !== index)
    if (twice !== undefined) return fail(`${where}.groups`, `"${twice}" is listed twice.`)
    sparky.groups = read
  }
  return sparky
}

/**
 * The greeting and groups a project's Sparky chat uses: its desk's, or the defaults for a desk that says nothing and
 * for a project made by hand, which is its own custom desk.
 */
export function deskSparky(desk: Pick<Desk, 'sparky'> | undefined): { greeting: string; groups: SparkyGroup[] } {
  return { greeting: desk?.sparky?.greeting ?? SPARKY_GREETING, groups: [...(desk?.sparky?.groups ?? SPARKY_GROUPS)] }
}

function readDeskTheme(value: unknown): PortableThemeFile {
  try {
    if (!isRecord(value)) throw new Error('The theme must be a palette object.')
    if (value.version === 2) return readThemeTemplate(value)
    if (Object.keys(value).some(key => !['name', 'scheme', 'version', 'tokens'].includes(key))) {
      throw new Error('Use only a name, color scheme, format version and token values.')
    }
    const theme = validateTheme(value)
    return { ...theme, tokens: { ...theme.tokens } }
  } catch (error) {
    return fail('Desk theme', error instanceof Error ? error.message : 'The palette is invalid.')
  }
}

function readRelease(value: unknown, repository: string | undefined): Desk['release'] {
  if (typeof value === 'string' && repository !== undefined && DESK_RELEASE_TAG.test(value)) return value
  if (isRecord(value) && typeof value.tag === 'string' && /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(value.tag) &&
    typeof value.commit === 'string' && /^[0-9a-f]{40}$/.test(value.commit)) return { tag: value.tag, commit: value.commit }
  if (value === undefined && repository === undefined) return
  return fail('release', repository === undefined ? 'must identify a published tag and exact commit.' : 'must identify a vX.Y.Z tag or a published tag and exact commit.')
}

/**
 * Read a desk file. Fields this app does not know are left out, so an older app reads a newer desk of the same
 * format; a kind, a target or a detector it does not know refuses the whole desk, never half of it.
 * @param value - the parsed JSON.
 * @returns the desk, holding only what this app understands.
 * @throws {DeskError} with a sentence naming the place in the file.
 */
export function readDesk(value: unknown): Desk {
  if (!isRecord(value)) return fail('The desk', 'must be a JSON object.')
  const deskId = id(value['id'], 'id')
  const tier = oneOf(value['tier'], DESK_TIERS, 'tier', 'The tier')
  const repository = value['repository']
  if (repository !== undefined && (tier !== 'public' || typeof repository !== 'string' || !DESK_REPOSITORY.test(repository))) {
    return fail('repository', 'must be a public desk repository at https://github.com/PerkOS-xyz/PerkOS-Desk-<name>.')
  }
  const release = readRelease(value['release'], repository)
  const releaseDeskId = tier === 'public' && typeof release === 'object' ? deskId : undefined
  const format = whole(value['format'], 'format')
  if (format > DESK_COLUMNS_FORMAT) return fail('format', `this desk was made for a newer PerkOS Runtime (format ${format}; this one reads ${DESK_COLUMNS_FORMAT}).`)
  if (value['columns'] !== undefined && format < DESK_COLUMNS_FORMAT) return fail('columns', `requires desk format ${DESK_COLUMNS_FORMAT}.`)
  if (!Array.isArray(value['seats']) || value['seats'].length === 0 || value['seats'].length > MOST.seats) return fail('seats', `a desk has 1 to ${MOST.seats} seats.`)
  const seats = value['seats'].map((seat, index) => readSeat(seat, `seats[${index}]`))
  const twice = seats.find((seat, index) => seats.findIndex(each => each.id === seat.id) !== index)
  if (twice !== undefined) return fail('seats', `two seats are called "${twice.id}".`)
  if (!Array.isArray(value['steps']) || value['steps'].length === 0 || value['steps'].length > MOST.steps) return fail('steps', `a desk has 1 to ${MOST.steps} steps.`)
  const steps = value['steps'].map((step, index): DeskStep => {
    const where = `steps[${index}]`
    if (!isRecord(step)) return fail(where, 'must be a step.')
    const questions: unknown = step['questions']
    if (!Array.isArray(questions) || questions.length === 0 || questions.length > MOST.questions) return fail(`${where}.questions`, `a step has 1 to ${MOST.questions} questions.`)
    return { id: id(step['id'], `${where}.id`), title: text(step['title'], `${where}.title`, LIMITS.title), questions: questions.map((question, at) => readQuestion(question, `${where}.questions[${at}]`, seats, releaseDeskId)) }
  })
  const questions = steps.flatMap(step => step.questions)
  const ids = [...steps.map(step => step.id), ...questions.map(question => question.id)]
  const repeated = ids.find((each, index) => ids.indexOf(each) !== index)
  if (repeated !== undefined) return fail('steps', `two steps or questions are called "${repeated}".`)
  // One answer per target, so the person is never asked the same thing twice with two meanings.
  const targets = questions.flatMap(question => (question.kind === 'power' ? [question.asks] : question.kind === 'detected' ? [`shows ${question.shows}`] : question.kind === 'seat' ? [`seat ${question.seat}`] : [question.fills]))
  const doubled = targets.find((each, index) => targets.indexOf(each) !== index)
  if (doubled !== undefined) return fail('steps', `"${doubled}" is asked twice.`)
  if (!targets.includes('project.name')) return fail('steps', 'one question must ask the project\'s name.')
  const unasked = seats.find(seat => !targets.includes(`seat ${seat.id}`))
  if (unasked !== undefined) return fail('steps', `the seat "${unasked.id}" has no question, so the person would never see it.`)
  const pluginsLock = value['pluginsLock'] === undefined && seats.some(seat => seat.uses?.length)
    ? JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE, plugins: {} }) : value['pluginsLock']
  if (pluginsLock !== undefined) {
    if (typeof pluginsLock !== 'string' || pluginsLock.length > 65_536) return fail('pluginsLock', 'must contain the published lock JSON.')
    try { parsePluginsLock(pluginsLock) } catch (error) { return fail('pluginsLock', String(error)) }
  }
  return {
    id: deskId,
    format,
    version: whole(value['version'], 'version'),
    tier,
    name: text(value['name'], 'name', LIMITS.name),
    description: text(value['description'], 'description', LIMITS.description, { empty: true }),
    seats,
    steps,
    ...(repository === undefined ? {} : { repository }),
    ...(release === undefined ? {} : { release }),
    ...(typeof pluginsLock === 'string' ? { pluginsLock } : {}),
    ...(value['columns'] === undefined ? {} : { columns: readColumns(value['columns'], seats) }),
    ...(value['theme'] === undefined ? {} : { theme: readDeskTheme(value['theme']) }),
    ...(value['home'] === undefined ? {} : { home: readHome(value['home']) }),
    ...(value['sparky'] === undefined ? {} : { sparky: readSparky(value['sparky']) }),
  }
}

/** Check the descriptor, including its theme, before producing a publish payload. */
export function serializeDeskForPublish(value: unknown): string {
  return JSON.stringify(readDesk(value))
}

export function isDeskImport(id: string): boolean {
  return /^local-import-[0-9a-f]{24}$/.test(id)
}

export function isPortableDesk(desk: Desk): boolean {
  return desk.tier === 'public' && !desk.repository && !desk.release && !desk.pluginsLock && !desk.seats.some(seat => seat.uses?.length)
}

/** Read a downloaded JSON payload before making the desk available. */
export function parseDownloadedDesk(json: string): Desk {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return fail('The downloaded desk', 'must be valid JSON.')
  }
  return readDesk(value)
}

/** @returns the desk as a list shows it. */
export function deskCard(desk: Desk): DeskCard {
  return { id: desk.id, version: desk.version, tier: desk.tier, name: desk.name, description: desk.description, seats: desk.seats.length }
}

/** @returns which of two copies of a desk to keep: the newer version, and the first one when they are the same. */
export function newerDesk(have: Desk, offered: Desk): Desk {
  return offered.id === have.id && offered.version > have.version ? offered : have
}

/** What the app found in the folder the person chose, as it is now. Each task reads the repository again from its own copy. */
export interface DeskLook {
  /** The folder's full path on this computer. */
  folder: string
  /** Its last name, proposed as the project's name when the repository has none. */
  name: string
  /** False when the folder is not a git repository. */
  repo: boolean
  /** `owner/repo` when its origin is on GitHub. */
  github?: string
  /** The branch checked out now. */
  branch?: string
  /** Files changed and not committed. */
  changed: number
  /** The repository's own setup command, run once per task. */
  setup?: DeskCommand
  /** The repository's own checks, run after each task. */
  checks: DeskCommand[]
}

/** A command the repository asks for. In Ask first only plain installs, builds and tests run on their own. */
export interface DeskCommand {
  label: string
  command: string
  /** It runs when the project is in Ask first; otherwise it needs Full access. */
  runsInAskFirst: boolean
}

/** Who sits in a seat: an agent that already exists, or a new one. A seat left out stays empty. */
export type SeatAnswer =
  | { agentId: string }
  | { create: { name: string; runtime: string; model?: string; instructions?: string; dailyTokens?: number } }

/** What the person chose for what the team may do. One left out keeps the value a project made by hand has. */
export interface PowerAnswers {
  'project.access'?: 'ask' | 'full'
  'project.allow'?: string[]
  'project.review'?: 'person' | 'reviewer'
  /** The seat whose agent merges approved work; `null` for the person, on GitHub. */
  'project.merger'?: { seat: string } | null
  'project.mergeAfterApproval'?: boolean
  'project.selfRepair'?: boolean
  'project.autoRun'?: boolean
}

export interface DeskAnswers {
  /** Written answers and the folder, by question id. */
  values: Record<string, string>
  /** Who sits where, by seat id. */
  seats: Record<string, SeatAnswer>
  power: PowerAnswers
}

/** Who sits in a seat of a project, as every computer on it reads it. */
export interface ProjectSeat {
  seat: string
  role: string
  agentId: string
  agentName: string
  /** The computer the agent lives on. */
  nodeId: string
}

export interface DeskProfileOption {
  id: string
  name: string
  version?: number
}

export interface DeskProfileSeat {
  id: string
  name: string
  profiles: DeskProfileOption[]
}

export interface DeskProfilePreview {
  revision: string
  seat: ProjectSeat
  profile: DeskProfileOption
  runtime: string
  model?: string
  dailyTokens?: number
  access: import('./contract').AccessMode
  reviewSeat: boolean
  workspaceConfigured: boolean
  sanitizeKnowledge: boolean
  allowedCommands: number
  integrations: string[]
}

const POWER_CHECKS: { [K in PowerTarget]: (value: unknown, desk: Desk) => PowerAnswers[K] | undefined } = {
  'project.access': value => (value === 'ask' || value === 'full' ? value : undefined),
  'project.allow': value => (Array.isArray(value) && value.length <= 20 && value.every(each => typeof each === 'string' && each.trim() !== '' && each.length <= 120) ? value.map(each => (each as string).trim()) : undefined),
  'project.review': value => (value === 'person' || value === 'reviewer' ? value : undefined),
  'project.merger': (value, desk) => (value === null ? null : isRecord(value) && typeof value['seat'] === 'string' && desk.seats.some(seat => seat.id === value['seat']) ? { seat: value['seat'] } : undefined),
  'project.mergeAfterApproval': value => (typeof value === 'boolean' ? value : undefined),
  'project.selfRepair': value => (typeof value === 'boolean' ? value : undefined),
  'project.autoRun': value => (typeof value === 'boolean' ? value : undefined),
}

/**
 * Check what the person answered against the desk that asked. Nothing is taken that the desk did not ask for:
 * an answer for a question it does not have, or for a setting it does not ask about, is refused.
 * @returns the answers, tidied.
 * @throws {DeskError} with a sentence naming the question.
 */
export function checkAnswers(desk: Desk, value: unknown): DeskAnswers {
  if (!isRecord(value)) return fail('The answers', 'are missing.')
  const questions = desk.steps.flatMap(step => step.questions)
  const given = isRecord(value['values']) ? value['values'] : {}
  const values: Record<string, string> = {}
  for (const [key, answer] of Object.entries(given)) {
    const question = questions.find(each => each.id === key)
    if (question === undefined || question.kind === 'power' || question.kind === 'detected' || question.kind === 'seat') return fail(key, 'this desk has no written question by that name.')
    if (typeof answer !== 'string') return fail(question.label, 'must be text.')
    const most = question.kind === 'folder' ? 1024 : question.fills === 'project.name' ? LIMITS.projectName : LIMITS.projectGoal
    // What a person cannot see is dropped from what they wrote, and a one-line answer is one line. A folder's path is taken as it is.
    const written = question.kind === 'folder' ? answer.trim() : question.kind === 'long-text' ? withoutUnseen(answer).trim() : withoutUnseen(answer).replace(/\s+/g, ' ').trim()
    if (written.length > most) return fail(question.label, `is longer than ${most} characters.`)
    if (written !== '') values[key] = written
  }
  for (const question of questions) {
    if ((question.kind === 'text' || question.kind === 'long-text' || question.kind === 'folder') && (question.required === true || question.fills === 'project.name') && values[question.id] === undefined) return fail(question.label, 'needs an answer.')
  }

  const sat = isRecord(value['seats']) ? value['seats'] : {}
  const seats: Record<string, SeatAnswer> = {}
  for (const [key, answer] of Object.entries(sat)) {
    const seat = desk.seats.find(each => each.id === key)
    if (seat === undefined) return fail(key, 'this desk has no seat by that name.')
    if (!isRecord(answer)) return fail(seat.name, 'needs an agent or a new one.')
    if (typeof answer['agentId'] === 'string' && answer['agentId'] !== '' && answer['create'] === undefined) { seats[key] = { agentId: answer['agentId'] }; continue }
    const create = answer['create']
    if (!isRecord(create) || answer['agentId'] !== undefined) return fail(seat.name, 'takes an agent that exists or a new one, not both.')
    const name = text(create['name'], `${seat.name}: the agent's name`, LIMITS.name)
    if (name.toLowerCase() === 'sparky') return fail(seat.name, 'cannot be given to a new agent called Sparky, who already coordinates every project.')
    const runtime = text(create['runtime'], `${seat.name}: what the agent runs on`, 60)
    const tokens = create['dailyTokens']
    const model = typeof create['model'] === 'string' ? withoutUnseen(create['model']).replace(/\s+/g, ' ').trim().slice(0, 200) : ''
    const instructions = typeof create['instructions'] === 'string' ? withoutUnseen(create['instructions']).trim().slice(0, LIMITS.instructions) : ''
    if (tokens !== undefined && (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 0)) return fail(seat.name, 'has a daily limit that is not a whole number.')
    seats[key] = {
      create: {
        name,
        runtime,
        ...(model !== '' ? { model } : {}),
        ...(instructions !== '' ? { instructions } : {}),
        ...(typeof tokens === 'number' && tokens > 0 ? { dailyTokens: tokens } : {}),
      },
    }
  }
  for (const column of desk.columns ?? []) {
    if (column.seat !== undefined && seats[column.seat] === undefined) {
      return fail(column.label, `needs an agent in the "${column.seat}" seat.`)
    }
  }
  const empty = desk.seats.find(seat => seat.optional !== true && seats[seat.id] === undefined)
  if (empty !== undefined) return fail(empty.name, 'needs an agent.')
  const used = Object.values(seats).flatMap(seat => ('agentId' in seat ? [seat.agentId] : []))
  if (new Set(used).size !== used.length) return fail('The team', 'has the same agent in two seats.')

  const chosen = isRecord(value['power']) ? value['power'] : {}
  const asked = new Set(questions.flatMap(question => (question.kind === 'power' ? [question.asks] : [])))
  const power: PowerAnswers = {}
  for (const [key, answer] of Object.entries(chosen)) {
    const target = POWER_TARGETS.find(each => each === key)
    if (target === undefined || !asked.has(target)) return fail(key, 'this desk does not ask about that.')
    const checked = POWER_CHECKS[target](answer, desk)
    if (checked === undefined) return fail(key, 'has an answer the app does not offer.')
    Object.assign(power, { [target]: checked })
  }
  const merger = power['project.merger']
  if (merger !== undefined && merger !== null && seats[merger.seat] === undefined) return fail('Who merges', 'names a seat with nobody in it.')
  return { values, seats, power }
}

/** @returns the answer to the question that fills a target, if the person gave one. */
export function answerFor(desk: Desk, answers: DeskAnswers, target: TextTarget | DeskContextTarget | 'project.folder'): string | undefined {
  const question = desk.steps.flatMap(step => step.questions).find(each => (each.kind === 'text' || each.kind === 'long-text' || each.kind === 'folder') && each.fills === target)
  return question === undefined ? undefined : answers.values[question.id]
}
