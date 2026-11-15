/**
 * What Sparky can propose from Home: open a project that exists, or start one from a desk with a name and a goal
 * already talked through. Sparky only proposes. The window shows a button, and nothing happens until the person
 * presses it; starting a project still goes through the desk's own questions.
 *
 * The proposal is one last line of Sparky's answer. It is read against the projects and the desks this computer
 * really has, by their names: a line that names anything else proposes nothing.
 */
import type { DeskCard } from './desks'
import { withoutUnseen } from './unseen'

export type SparkyAction =
  | { kind: 'open'; projectId: string; orgId: string; name: string }
  | { kind: 'start'; deskId: string; deskName: string; name?: string; goal?: string }

/** A project as Home knows it. */
export interface KnownProject { projectId: string; orgId: string; name: string }

/** The word that opens a proposal line, as Sparky is told to write it. */
const OPENS = 'ACTION:'
/** A last line that is Sparky's own, whole or half written: it starts with the word in capitals, or is the start of it. */
const isProposalLine = (line: string): boolean => line.startsWith(OPENS) || (line.length >= 3 && OPENS.startsWith(line))
/** A proposal as a model may write it: small models miss the capitals, so the case is free here and what it names decides. */
const LINE = /^action:\s*(open|start)\b[ \t]*([\s\S]*)$/i
/** A name as it is compared and shown: one line, nothing unseen, no quotes around it and no full stop after it. */
const tidy = (value: string | undefined, most: number): string | undefined => {
  const clean = withoutUnseen(value ?? '').replace(/\s+/g, ' ').trim().replace(/^["'\u201c\u201d]+|["'\u201c\u201d.]+$/g, '').trim()
  return clean === '' ? undefined : clean.slice(0, most)
}
/** The form's own words for a blank, as a model repeats them: "name", "Project Name", "the goal in one sentence". */
const BLANK = /^((the|your|a)\s+)?((project|desk)('s)?\s+)?(name|goal|title)(\s+in\s+one\s+sentence)?$/i
/** The marks a model may leave around a blank: the form's brackets, others like them, and Markdown's. */
const MARKS = /^[<>[\]{}()`*_\\\s]+|[<>[\]{}()`*_\\\s]+$/g
/**
 * A blank left as the form showed it, such as "<name>", "[goal]" or "the project's name": nothing was agreed on.
 * It is told by the words, not by the brackets: a model may fill a blank in and keep the brackets around it.
 */
const unfilled = (value: string | undefined): boolean => value !== undefined && (core => core === '' || BLANK.test(core))(value.replace(MARKS, ''))
/** A value the model filled in but left inside the form's brackets, without them: "<Bakery site>" is Bakery site. */
const unwrapped = (value: string | undefined, most: number): string | undefined => (value !== undefined && /^(<[^<>]*>|\[[^[\]]*\])$/.test(value) ? tidy(value.slice(1, -1), most) : value)
/** Two names are the same when they read the same: a project called "Acme Inc." is the one proposed as Acme Inc. */
const same = (a: string, b: string): boolean => (tidy(a, 400) ?? '').toLowerCase() === (tidy(b, 400) ?? '').toLowerCase()

/** What Sparky is told about proposing, with the desks this computer has. */
export function actionBrief(desks: readonly DeskCard[]): string {
  return [
    desks.length === 0 ? 'No desks are on this computer.' : `Desks a new project can start from:\n${desks.map(desk => `- ${desk.name}: ${desk.description}`).join('\n')}`,
    'You cannot open, create, move or start anything yourself. You propose it, and the person presses a button.',
    'When the person wants to open one of the projects above, end your answer with one line of exactly this form: ACTION: open <the project\'s name>',
    desks.length === 0 ? '' : 'When they want to start a new project and you have agreed on a name and a goal, end your answer with one line of exactly this form: ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>',
    'Use only projects and desks named above, at most one such line, as the very last line, and only when the person asked for it. Never show that line as a suggestion to type.',
  ].filter(line => line !== '').join('\n')
}

/**
 * Read Sparky's answer: what the person sees, and what it proposes.
 * @param text - the answer, whole or as far as it has come.
 * @returns the answer without its last proposal line, and the proposal when it names something this computer has.
 */
export function readAction(text: string, projects: readonly KnownProject[], desks: readonly DeskCard[]): { text: string; action?: SparkyAction } {
  const lines = text.split('\n')
  let last = lines.length - 1
  while (last >= 0 && lines[last]!.trim() === '') last--
  if (last < 0) return { text }
  const line = lines[last]!.trim()
  const shown = lines.slice(0, last).join('\n').trimEnd()
  const action = proposed(line, projects, desks)
  // His form with its blanks is his line whatever its case: it proposes nothing and is never shown.
  if (action === null) return { text: shown }
  if (action !== undefined) return { text: shown, action }
  // In capitals the line is his, whatever it says, and is never shown. In any other case it is an answer's own
  // last line unless it names something this computer has: "Action: start with the login page" stays.
  return isProposalLine(line) ? { text: shown } : { text }
}

/**
 * @returns what a last line proposes, when it names a project or a desk this computer really has; null when it is
 *   the form he was shown, repeated with a blank left in it.
 */
function proposed(line: string, projects: readonly KnownProject[], desks: readonly DeskCard[]): SparkyAction | null | undefined {
  const match = LINE.exec(line)
  if (match === null) return undefined
  const rest = match[2] ?? ''
  if (match[1]!.toLowerCase() === 'open') {
    const name = tidy(rest, 200)
    if (unfilled(name)) return null
    const found = name === undefined ? [] : projects.filter(project => same(project.name, name))
    // Two projects of the same name, in two businesses: Sparky cannot say which, so it proposes neither.
    return found.length === 1 ? { kind: 'open', projectId: found[0]!.projectId, orgId: found[0]!.orgId, name: found[0]!.name } : undefined
  }
  const [deskName, name, ...goal] = rest.split('|')
  const desk = desks.find(each => same(each.name, tidy(deskName, 60) ?? '') || same(each.id, tidy(deskName, 60) ?? ''))
  if (desk === undefined) return unfilled(tidy(deskName, 60)) ? null : undefined
  const givenName = tidy(name, 120)
  const givenGoal = tidy(goal.join('|'), 1000)
  // A small model may repeat the form it was shown instead of filling it in: that proposes no project.
  if (unfilled(givenName) || unfilled(givenGoal)) return null
  const projectName = unwrapped(givenName, 120)
  const projectGoal = unwrapped(givenGoal, 1000)
  return { kind: 'start', deskId: desk.id, deskName: desk.name, ...(projectName === undefined ? {} : { name: projectName }), ...(projectGoal === undefined ? {} : { goal: projectGoal }) }
}

/**
 * @returns an answer without a proposal line, whole or half written: as the person sees it while it is still arriving, and
 *   where no button is made from it. It hides exactly what `readAction` hides for a line that names nothing.
 */
export function withoutAction(text: string): string {
  const lines = text.split('\n')
  let last = lines.length - 1
  while (last >= 0 && lines[last]!.trim() === '') last--
  if (last < 0) return text
  const line = lines[last]!.trim()
  // Half written: "ACT", "ACTION", "ACTION: st" all stay out of sight until the answer is whole. Only in capitals, as he is told to write it.
  return isProposalLine(line) ? lines.slice(0, last).join('\n').trimEnd() : text
}

/** @returns the words on the button for a proposal. */
export function actionLabel(action: SparkyAction): string {
  return action.kind === 'open' ? `Open ${action.name}` : action.name === undefined ? `Start a ${action.deskName} desk` : `Start ${action.name} on a ${action.deskName} desk`
}

/**
 * Sparky's answers as a chat shows them where no button is made: without their proposal lines.
 * @param proposes - whether the agent is Sparky, who is told to write such lines. Anyone else's words are left as they are.
 */
export function withoutActions<T extends { role: string; content: string }>(proposes: boolean, history: readonly T[]): readonly T[] {
  return proposes ? history.map(message => (message.role === 'assistant' ? { ...message, content: withoutAction(message.content) } : message)) : history
}

