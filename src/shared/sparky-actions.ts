/**
 * What Sparky can propose from Home: open a project that exists, or start one from a desk with a name and a goal
 * already talked through. Sparky only proposes. The window shows a button, and nothing happens until the person
 * presses it.
 *
 * The proposal is one last line of Sparky's answer. It is read against the projects and the desks this computer
 * really has, by their names. A new project proposal can ask the person to fill in missing answers.
 */
import { OPERATIONS_ROUTINE_DESK_ID, type DeskCard } from './desks'
import { SUPPORT_TRIAGE_DESK_ID } from './support'
import { withoutUnseen } from './unseen'

export type SparkyAction =
  | { kind: 'open'; projectId: string; orgId: string; name: string }
  | { kind: 'start'; deskId: string; deskName: string; name?: string; goal?: string; folder?: string }
  | { kind: 'create'; deskId?: string; deskName: string; seed: ProjectSeed; seatProblem?: string }

export interface ProjectSeed {
  name?: string
  goal?: string
  folder?: string
  seats?: Record<string, string>
}

/** A project as Home knows it. */
export interface KnownProject { projectId: string; orgId: string; name: string }

/** The word that opens a proposal line, as Sparky is told to write it. */
const OPENS = 'ACTION:'
const ABSOLUTE_FOLDER = /^(?:\/|[a-z]:[\\/]|\\\\)/i
/** A last line that is Sparky's own, whole or half written: it starts with the word in capitals, or is the start of it. */
const isProposalLine = (line: string): boolean => line.startsWith(OPENS) || (line.length >= 3 && OPENS.startsWith(line))
/** A proposal as a model may write it: small models miss the capitals, so the case is free here and what it names decides. */
const LINE = /^action:\s*(open|start)\b[ \t]*([\s\S]*)$/i
/** A name as it is compared and shown: one line, nothing unseen, no quotes around it and no full stop after it. */
const tidy = (value: string | undefined, most: number): string | undefined => {
  const clean = withoutUnseen(value ?? '').replace(/\s+/g, ' ').trim().replace(/^["'\u201c\u201d]+|["'\u201c\u201d.]+$/g, '').trim()
  return clean === '' ? undefined : clean.slice(0, most)
}
/** The marks a model may leave around a value: the form's brackets, others like them, and Markdown's. */
const MARKS = /^[<>[\]{}()`*_\\\s]+|[<>[\]{}()`*_\\\s]+$/g
/** A value that opens with a mark and closes with one, a full stop or the like after it allowed. */
const WRAPPED = /^[<[{(`*_\\][\s\S]*[>\]})`*_][\s.,:;!?]*$/
/** Every word the form uses for its blanks, and the small words a model puts between them. */
const FORM_WORD = /^(the|your|a|an|of|for|in|one|here|new|short|project('s)?|desk('s)?|name|goal|title|sentence)$/i
/** The form's blanks word for word, as a model repeats them without their brackets: "the project's name". */
const FORM_PHRASE = /^((the|your)\s+)?((project|desk)('s)?\s+(name|title)|goal\s+in\s+one\s+sentence)$/i
/**
 * A blank left as the form showed it: nothing was agreed on. It is told by its words, not by its brackets, since a
 * model may fill a blank in and keep the brackets. Inside marks, such as "<name>", "[Project Name]" or
 * "`<project_name>`", any words of the form are a blank. Without marks only the form's own phrases are, such as
 * "the goal in one sentence": a project may really be called Goal.
 */
const unfilled = (value: string | undefined): boolean => {
  if (value === undefined) return false
  const inside = value.replace(MARKS, '')
  // Inside marks means a mark on each side: one at a single edge, like the ")" of ":)", wraps nothing.
  const wrapped = WRAPPED.test(value)
  const core = inside.replace(/[\u2018\u2019]/g, "'").replace(/[_-]+/g, ' ').replace(/[\s.,:;!?]+$/, '').trim()
  if (!wrapped) return FORM_PHRASE.test(core)
  return core === '' || core.split(/\s+/).every(word => FORM_WORD.test(word))
}
/** One layer of what a model may keep around a value it filled in: the form's brackets, escaped or not, or Markdown's marks. */
const LAYER = /^(?:\\?<([^<>]*?)\\?>|\[([^[\]]*)\]|`([^`]*)`|\*{1,3}([^*]*)\*{1,3}|_{1,2}([^_]*)_{1,2})$/
/** A value without the layers around it: "<Bakery site>" and "**`Bakery site`**" are Bakery site. */
const unwrapped = (value: string | undefined, most: number, clean = tidy): string | undefined => {
  let now = value
  // Every layer taken off shortens it, so this ends.
  for (;;) {
    const inner = now === undefined ? null : LAYER.exec(now)
    if (inner === null) return now
    now = clean(inner.slice(1).find(part => part !== undefined), most)
  }
}
/** A path keeps its internal spaces and trailing dots, which may belong to the folder name. */
const tidyFolder = (value: string | undefined): string | undefined =>
  (value ?? '').trim().replace(/^(["'])(.*)\1$/, '$2') || undefined
/**
 * The form he was shown, repeated with a blank left in it, in any letter case: "action: start Development | <name> |
 * <goal>". It is his line, it proposes nothing, and it is never shown. Told from the line alone, so that it is
 * hidden the same way while an answer arrives and once it is whole.
 */
const repeatsForm = (line: string): boolean => {
  const match = LINE.exec(line)
  if (match === null) return false
  const rest = match[2] ?? ''
  return match[1]!.toLowerCase() === 'open' ? unfilled(tidy(rest, 200)) : rest.split('|').some(part => unfilled(tidy(part, 1000)))
}
/** Two names are the same when they read the same: a project called "Acme Inc." is the one proposed as Acme Inc. */
const same = (a: string, b: string): boolean => (tidy(a, 400) ?? '').toLowerCase() === (tidy(b, 400) ?? '').toLowerCase()

/** What Sparky is told about proposing, with the desks this computer has. */
export function actionBrief(desks: readonly DeskCard[]): string {
  const both = desks.some(desk => desk.id === OPERATIONS_ROUTINE_DESK_ID) && desks.some(desk => desk.id === SUPPORT_TRIAGE_DESK_ID)
  return [
    desks.length === 0 ? 'No desks are on this computer.' : `Desks a new project can start from:\n${desks.map(desk => `- ${desk.name}: ${desk.description}`).join('\n')}`,
    'You cannot open, create, move or start anything yourself. You propose it, and the person presses a button.',
    'When the person wants to open one of the projects above, end your answer with one line of exactly this form: ACTION: open <the project\'s name>',
    desks.length === 0 ? '' : 'When they want a Desk recommendation or ask to review its setup, use: ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>',
    desks.length === 0 ? '' : 'For that setup form, leave out the folder and seats. The person can pick them in the wizard.',
    desks.length === 0 ? '' : 'Use the longer form only if they ask to create the project and give you a folder: ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence> | <absolute folder path> | seats: {"seat name":"agent name"}',
    desks.length === 0 ? '' : 'A Desk is a template. If they ask to open its setup, use ACTION: start. ACTION: open is for an existing project.',
    desks.length === 0 ? '' : 'Explain why the recommended desk fits using its description above. When the first outcome could fit several desks, ask which outcome to start with. Leave the desk field blank so the person can choose in the picker.',
    both ? 'Operations Routine fits an internal process or data anomaly that needs a research memo and an escalation draft based on accepted findings. Support Triage fits an incoming customer report or support ticket.' : '',
    desks.length === 0 ? '' : 'Leave the Desk’s seats, review and permissions to the setup card.',
    desks.length === 0 ? '' : 'For the longer form, copy the folder path exactly into its own field. Use only seats and agents the person named, or {} when none were specified. Keep the field separators and leave unknown fields blank.',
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
  if (action !== undefined) return { text: shown, action }
  // In capitals the line is his, whatever it says, and is never shown; so is his form with a blank left in it,
  // whatever its case. Any other line is an answer's own last line unless it names something this computer has:
  // "Action: start with the login page" stays.
  return isProposalLine(line) || repeatsForm(line) ? { text: shown } : { text }
}

/** @returns what a last line proposes, when it names a project or a desk this computer really has. */
function proposed(line: string, projects: readonly KnownProject[], desks: readonly DeskCard[]): SparkyAction | undefined {
  const match = LINE.exec(line)
  if (match === null) return undefined
  const rest = match[2] ?? ''
  // A name is looked up as it was written first, then without the brackets a model may have kept around it.
  const named = <T>(written: string | undefined, most: number, find: (name: string) => T[]): T[] => {
    const given = tidy(written, most)
    const asWritten = given === undefined ? [] : find(given)
    const bare = unwrapped(given, most)
    return asWritten.length > 0 || bare === undefined || bare === given ? asWritten : find(bare)
  }
  if (match[1]!.toLowerCase() === 'open') {
    // A project this computer has opens whatever it is called, a project called Goal included.
    const found = named(rest, 200, name => projects.filter(project => same(project.name, name)))
    // Two projects of the same name, in two businesses: Sparky cannot say which, so it proposes neither.
    return found.length === 1 ? { kind: 'open', projectId: found[0]!.projectId, orgId: found[0]!.orgId, name: found[0]!.name } : undefined
  }
  const [deskName, name, ...goal] = rest.split('|')
  const matchingDesks = named(deskName, 60, wanted => desks.filter(each => same(each.name, wanted) || same(each.id, wanted)))
  const seatsAt = /\|\s*seats:\s*/i.exec(rest)
  if (seatsAt !== null) {
    const desk = matchingDesks.length === 1 ? matchingDesks[0] : undefined
    const [, writtenName, ...fields] = rest.slice(0, seatsAt.index).split('|')
    const provided = (value: string | undefined): string | undefined =>
      unfilled(tidy(value, 1000)) ? undefined : unwrapped(tidyFolder(withoutUnseen(value ?? '')), 0, tidyFolder)
    const projectName = provided(writtenName)
    if (desk !== undefined && fields.length === 1) {
      // The model omitted the folder field. Keep the brief and let setup select the folder and seats.
      const writtenGoal = provided(fields[0])
      const trailingFolder = /^(.+[.!?])\s+(\S+)$/.exec(writtenGoal ?? '')
      const goal = trailingFolder !== null && ABSOLUTE_FOLDER.test(trailingFolder[2]!) ? trailingFolder[1] : writtenGoal
      return { kind: 'start', deskId: desk.id, deskName: desk.name, ...(projectName === undefined ? {} : { name: projectName }),
        ...(goal === undefined || ABSOLUTE_FOLDER.test(goal) ? {} : { goal }) }
    }
    const projectGoal = provided(fields.slice(0, -1).join('|'))
    const folder = unwrapped(tidyFolder(fields.at(-1)), 0, tidyFolder)
    const seed: ProjectSeed = {
      ...(projectName === undefined ? {} : { name: projectName }),
      ...(projectGoal === undefined ? {} : { goal: projectGoal }),
      ...(folder === undefined || !ABSOLUTE_FOLDER.test(folder) ? {} : { folder }),
    }
    let seatProblem: string | undefined
    try {
      const seats: unknown = JSON.parse(rest.slice(seatsAt.index + seatsAt[0].length))
      if (seats === null || typeof seats !== 'object' || Array.isArray(seats)) throw new Error()
      const entries = Object.entries(seats)
      seed.seats = Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== ''))
      if (entries.some(([, value]) => typeof value !== 'string')) throw new Error()
    } catch {
      seatProblem = 'The proposed seat assignments could not be read.'
    }
    return {
      kind: 'create', deskName: desk?.name ?? (matchingDesks.length > 1 || unfilled(tidy(deskName, 60)) ? '' : tidy(deskName, 60) ?? ''), seed,
      ...(desk === undefined ? {} : { deskId: desk.id }),
      ...(seatProblem === undefined ? {} : { seatProblem }),
    }
  }
  if (matchingDesks.length !== 1) return undefined
  const desk = matchingDesks[0]!
  const givenName = tidy(name, 120)
  // Goals may contain pipes, so only an absolute path at the end counts as a folder.
  const lastField = goal.length > 1 ? unwrapped(tidyFolder(goal.at(-1)), 0, tidyFolder) : undefined
  const folder = lastField !== undefined && ABSOLUTE_FOLDER.test(lastField) ? lastField : undefined
  const givenGoal = tidy((folder === undefined ? goal : goal.slice(0, -1)).join('|'), 1000)
  // A small model may repeat the form it was shown instead of filling it in: that proposes no project.
  if (unfilled(givenName) || unfilled(givenGoal)) return undefined
  const projectName = unwrapped(givenName, 120)
  const projectGoal = unwrapped(givenGoal, 1000)
  return { kind: 'start', deskId: desk.id, deskName: desk.name, ...(projectName === undefined ? {} : { name: projectName }), ...(projectGoal === undefined ? {} : { goal: projectGoal }), ...(folder === undefined ? {} : { folder }) }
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
  // Half written: "ACT", "ACTION", "ACTION: st" all stay out of sight until the answer is whole. Only in capitals, as
  // he is told to write it; his form with a blank left in it is hidden in any case, as `readAction` hides it.
  return isProposalLine(line) || repeatsForm(line) ? lines.slice(0, last).join('\n').trimEnd() : text
}

/** @returns the words on the button for a proposal. */
export function actionLabel(action: SparkyAction): string {
  if (action.kind === 'create') return 'Create project'
  return action.kind === 'open' ? `Open ${action.name}` : action.name === undefined ? `Start a ${action.deskName} desk` : `Start ${action.name} on a ${action.deskName} desk`
}

/**
 * Sparky's answers as a chat shows them where no button is made: without their proposal lines.
 * @param proposes - whether the agent is Sparky, who is told to write such lines. Anyone else's words are left as they are.
 */
export function withoutActions<T extends { role: string; content: string }>(proposes: boolean, history: readonly T[]): readonly T[] {
  return proposes ? history.map(message => (message.role === 'assistant' ? { ...message, content: withoutAction(message.content) } : message)) : history
}

