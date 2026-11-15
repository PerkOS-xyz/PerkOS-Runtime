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

/** The words that open a proposal line, exactly as Sparky is told to write them: an answer's own "Action: ..." is not one. */
const OPENS = 'ACTION:'
const LINE = /^ACTION:\s*(open|start)\b[ \t]*(.*)$/
/** A name as it is compared and shown: one line, nothing unseen, no quotes around it and no full stop after it. */
const tidy = (value: string | undefined, most: number): string | undefined => {
  const clean = withoutUnseen(value ?? '').replace(/\s+/g, ' ').trim().replace(/^["'\u201c\u201d]+|["'\u201c\u201d.]+$/g, '').trim()
  return clean === '' ? undefined : clean.slice(0, most)
}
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
  // The verb may come in any case; the opening word may not.
  const line = last < 0 ? '' : lines[last]!.trim()
  const match = line.startsWith(OPENS) ? LINE.exec(OPENS + line.slice(OPENS.length).replace(/^(\s*)(open|start)\b/i, (_all, gap: string, verb: string) => gap + verb.toLowerCase())) : null
  if (match === null) return { text }
  const shown = lines.slice(0, last).join('\n').trimEnd()
  const rest = match[2] ?? ''
  if (match[1] === 'open') {
    const name = tidy(rest, 200)
    const found = name === undefined ? [] : projects.filter(project => same(project.name, name))
    // Two projects of the same name, in two businesses: Sparky cannot say which, so it proposes neither.
    return found.length === 1 ? { text: shown, action: { kind: 'open', projectId: found[0]!.projectId, orgId: found[0]!.orgId, name: found[0]!.name } } : { text: shown }
  }
  const [deskName, name, ...goal] = rest.split('|')
  const desk = desks.find(each => same(each.name, tidy(deskName, 60) ?? '') || same(each.id, tidy(deskName, 60) ?? ''))
  if (desk === undefined) return { text: shown }
  const projectName = tidy(name, 120)
  const projectGoal = tidy(goal.join('|'), 1000)
  return { text: shown, action: { kind: 'start', deskId: desk.id, deskName: desk.name, ...(projectName === undefined ? {} : { name: projectName }), ...(projectGoal === undefined ? {} : { goal: projectGoal }) } }
}

/** @returns an answer as the person sees it while it is still arriving: without a proposal line, whole or half written. */
export function withoutAction(text: string): string {
  const lines = text.split('\n')
  let last = lines.length - 1
  while (last >= 0 && lines[last]!.trim() === '') last--
  if (last < 0) return text
  const line = lines[last]!.trim()
  // Half written: "ACT", "ACTION", "ACTION: st" all stay out of sight until the answer is whole. Only in capitals, as he is told to write it.
  return line.startsWith(OPENS) || (line.length >= 3 && OPENS.startsWith(line)) ? lines.slice(0, last).join('\n').trimEnd() : text
}

/** @returns the words on the button for a proposal. */
export function actionLabel(action: SparkyAction): string {
  return action.kind === 'open' ? `Open ${action.name}` : action.name === undefined ? `Start a ${action.deskName} desk` : `Start ${action.name} on a ${action.deskName} desk`
}
