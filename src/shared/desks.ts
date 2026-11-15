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

/** The format this app reads. A desk made for a newer one is refused with a sentence, never half read. */
export const DESK_FORMAT = 1

/** Who can reach a desk. The app never switches a feature off by tier: a tier only says where a desk comes from. */
export const DESK_TIERS = ['public', 'account', 'member'] as const
export type DeskTier = typeof DESK_TIERS[number]

/** What a written answer may fill. */
export const TEXT_TARGETS = ['project.name', 'project.goal'] as const
export type TextTarget = typeof TEXT_TARGETS[number]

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
}

export type DeskQuestion =
  | { id: string; kind: 'text' | 'long-text'; fills: TextTarget; label: string; help?: string; required?: boolean; default?: string; from?: 'repository-name' }
  | { id: string; kind: 'folder'; fills: 'project.folder'; label: string; help?: string; required?: boolean }
  | { id: string; kind: 'detected'; shows: DeskDetector }
  | { id: string; kind: 'seat'; seat: string }
  | { id: string; kind: 'power'; asks: PowerTarget }

export interface DeskStep {
  id: string
  title: string
  questions: DeskQuestion[]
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
}

/** How a desk shows in a list, before it is opened. */
export type DeskCard = Pick<Desk, 'id' | 'version' | 'tier' | 'name' | 'description'> & { seats: number }

/** What a project keeps of the desk it came from: enough to say so, and nothing that changes when the desk does. */
export interface DeskOrigin {
  id: string
  version: number
  name: string
}

const ID = /^[a-z][a-z0-9-]{0,39}$/
const LIMITS = { name: 60, description: 300, title: 60, label: 160, help: 300, role: 40, instructions: 8000, projectName: 120, projectGoal: 1000 } as const
const MOST = { seats: 8, steps: 6, questions: 10 } as const

/** Characters a person cannot see: zero width, direction marks and the like. Built from numbers so this file holds none. */
const UNSEEN = new RegExp(`[${[[0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]].map(([from, to]) => `\\u{${from!.toString(16)}}-\\u{${to!.toString(16)}}`).join('')}]`, 'u')
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** Thrown with a sentence the person can read, naming the place in the file. */
export class DeskError extends Error {}

const fail = (where: string, what: string): never => { throw new DeskError(`${where}: ${what}`) }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function text(value: unknown, where: string, most: number, options: { empty?: boolean; lines?: boolean } = {}): string {
  if (typeof value !== 'string') return fail(where, 'must be text.')
  // Before trimming: a mark at either end is as unseen as one in the middle.
  if (UNSEEN.test(value) || CONTROL.test(value)) return fail(where, 'holds characters that cannot be seen.')
  const clean = value.trim()
  if (clean === '' && options.empty !== true) return fail(where, 'cannot be empty.')
  if (clean.length > most) return fail(where, `is longer than ${most} characters.`)
  if (options.lines !== true && /[\r\n]/.test(clean)) return fail(where, 'must be one line.')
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
  if (typeof value !== 'string' || !known.includes(value as T)) return fail(where, `${what} "${String(value).slice(0, 40)}" is not one this app knows.`)
  return value as T
}

/** A question's own fields and nothing else: a desk cannot slip a field past the rule for its kind. */
function only(record: Record<string, unknown>, allowed: readonly string[], where: string, why: string): void {
  const extra = Object.keys(record).find(key => !allowed.includes(key))
  if (extra !== undefined) fail(`${where}.${extra}`, why)
}

function readSeat(value: unknown, where: string): DeskSeat {
  if (!isRecord(value)) return fail(where, 'must be a seat.')
  const name = text(value['name'], `${where}.name`, LIMITS.name)
  // Sparky coordinates every project and is found by its name: no seat takes that name.
  if (name.toLowerCase() === 'sparky') return fail(`${where}.name`, 'cannot be Sparky, who already coordinates every project.')
  return {
    id: id(value['id'], `${where}.id`),
    role: text(value['role'], `${where}.role`, LIMITS.role),
    name,
    ...(value['optional'] === undefined ? {} : { optional: value['optional'] === true }),
    ...(value['instructions'] === undefined ? {} : { instructions: text(value['instructions'], `${where}.instructions`, LIMITS.instructions, { lines: true }) }),
  }
}

function readQuestion(value: unknown, where: string, seats: readonly DeskSeat[]): DeskQuestion {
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
  const fills = oneOf(value['fills'], TEXT_TARGETS, `${where}.fills`, 'What the answer fills')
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
 * Read a desk file. Fields this app does not know are left out, so an older app reads a newer desk of the same
 * format; a kind, a target or a detector it does not know refuses the whole desk, never half of it.
 * @param value - the parsed JSON.
 * @returns the desk, holding only what this app understands.
 * @throws {DeskError} with a sentence naming the place in the file.
 */
export function readDesk(value: unknown): Desk {
  if (!isRecord(value)) return fail('The desk', 'must be a JSON object.')
  const format = whole(value['format'], 'format')
  if (format > DESK_FORMAT) return fail('format', `this desk was made for a newer PerkOS Runtime (format ${format}; this one reads ${DESK_FORMAT}).`)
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
    return { id: id(step['id'], `${where}.id`), title: text(step['title'], `${where}.title`, LIMITS.title), questions: questions.map((question, at) => readQuestion(question, `${where}.questions[${at}]`, seats)) }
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
  return {
    id: id(value['id'], 'id'),
    format,
    version: whole(value['version'], 'version'),
    tier: oneOf(value['tier'], DESK_TIERS, 'tier', 'The tier'),
    name: text(value['name'], 'name', LIMITS.name),
    description: text(value['description'], 'description', LIMITS.description, { empty: true }),
    seats,
    steps,
  }
}

/** @returns the desk as a list shows it. */
export function deskCard(desk: Desk): DeskCard {
  return { id: desk.id, version: desk.version, tier: desk.tier, name: desk.name, description: desk.description, seats: desk.seats.length }
}

/** @returns which of two copies of a desk to keep: the newer version, and the first one when they are the same. */
export function newerDesk(have: Desk, offered: Desk): Desk {
  return offered.id === have.id && offered.version > have.version ? offered : have
}
