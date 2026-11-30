/**
 * How a message from Sparky reads in the board's notices: a kind, a short
 * headline and, folded away, the long detail (often a reviewer's markdown).
 * Messages written before `detail` existed carry everything in `text`, so the
 * headline is cut from it here.
 */
import type { CoordinationMessage, Task } from './contract'

export type NoticeKind = 'computer' | 'wait' | 'rounds' | 'attention'

export interface NoticeParts {
  kind: NoticeKind
  headline: string
  detail?: string
}

/** Longer than this, a message without its own detail is split at its first colon. */
const SHORT = 160

export function noticeKind(message: Pick<CoordinationMessage, 'taskId' | 'action' | 'text'>): NoticeKind {
  if (message.taskId === undefined) return 'computer'
  if (message.action?.kind === 'drop-wait') return 'wait'
  if (/reviewer rounds|sent it back three times/i.test(message.text)) return 'rounds'
  return 'attention'
}

function sentence(text: string): string {
  const trimmed = text.trim().replace(/[\s:.]+$/, '')
  // A name that carries its own capitals, such as "zkNexus's Mac mini", is left as its owner wrote it.
  const first = /^\S+/.exec(trimmed)?.[0] ?? ''
  return trimmed === '' || /[A-Z]/.test(first.slice(1)) ? trimmed : trimmed[0]!.toUpperCase() + trimmed.slice(1)
}

/** The parts of a message, without repeating the task the row already names. */
export function noticeParts(message: Pick<CoordinationMessage, 'taskId' | 'action' | 'text' | 'detail'>, task?: Pick<Task, 'code' | 'name'>): NoticeParts {
  const kind = noticeKind(message)
  let headline = message.text.trim()
  let detail = message.detail?.trim()
  if (detail === undefined && headline.length > SHORT) {
    const cut = headline.indexOf(': ')
    if (cut > 0 && cut < SHORT) {
      detail = headline.slice(cut + 2).trim()
      headline = headline.slice(0, cut)
    }
  }
  if (task !== undefined) {
    for (const known of [task.code, task.name]) if (known !== undefined && known !== '') headline = headline.split(known).join(' ')
    headline = headline.replace(/\s+/g, ' ')
  }
  // Old messages repeat who it is for: "needs you: Waiting for you: ...".
  headline = sentence(headline.trim().replace(/^(needs you:\s*)?(waiting for you:\s*)?/i, ''))
  // "Needs you" says nothing: a short detail is the real headline.
  if ((headline === '' || /^needs you$/i.test(headline)) && detail !== undefined && detail.length <= SHORT) {
    headline = sentence(detail.replace(/^Waiting for you:\s*/i, ''))
    detail = undefined
  }
  return { kind, headline: headline === '' ? 'Needs you' : headline, ...(detail === undefined || detail === '' ? {} : { detail }) }
}

/** Markdown from a reviewer, as plain lines: no headings marks, emphasis, table rules or pipes. */
export function plainNote(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line))
    .map(line => {
      let each = line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1')
      if (/^\s*\|.*\|\s*$/.test(each)) each = each.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()).filter(Boolean).join(' · ')
      return each.trimEnd()
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

type Asked = Pick<CoordinationMessage, 'kind' | 'to' | 'ok' | 'taskId' | 'action' | 'text' | 'review'>
type Known = Pick<Task, 'id' | 'name' | 'status' | 'code' | 'parents'>

const named = (task: Pick<Task, 'code' | 'name'>): string => task.code ?? task.name

/**
 * Why a question about a task no longer needs the person: the task is done or
 * gone, the wait it asked about ended, or the task left the Review it was
 * stuck in. Questions about a computer are not judged here.
 * @param message - a message in the project.
 * @param find - the project's task with that id, in any cycle.
 * @returns what to answer it with, or undefined while it still needs the person.
 */
export function settledBy(message: Asked, find: (taskId: string) => Known | undefined): string | undefined {
  if (message.kind !== 'question' || message.to !== 'person' || message.ok === true || message.taskId === undefined) return undefined
  if (message.action?.kind === 'accept-rule') return undefined
  const task = find(message.taskId)
  if (task === undefined) return 'The task was deleted.'
  if (task.status === 'Done') return `${named(task)} is done.`
  if (message.action?.kind === 'drop-wait') {
    const parentId = message.action.parentId
    if (!(task.parents ?? []).includes(parentId)) return `${named(task)} no longer waits for it.`
    const parent = find(parentId)
    if (parent === undefined) return 'The task it waited for was deleted.'
    if (parent.status === 'Done') return `${named(parent)} is done, so ${named(task)} can start.`
    return message.action.blockerId !== undefined || parent.status === 'Review' ? undefined : `${named(parent)} is no longer stuck in Review.`
  }
  // Messages written before `review` existed: these two kinds are only asked in Review.
  const inReview = message.review === true || message.action?.kind === 'review-again' || noticeKind(message) === 'rounds'
  return inReview && task.status !== 'Review' ? `${named(task)} left Review.` : undefined
}

/** What a card says once Sparky asked the person about its task. */
export const ASKED = 'Sparky asked you about it.'

/** What a card says once the person asked for another review of its task. */
export const ASKED_AGAIN = 'The person asked Sparky to review it again.'

/**
 * Sparky's line on a card. "Asked you" shows only while that question is open:
 * answered or settled, the card stops pointing at a question that is gone.
 * @param task - the card's task.
 * @param open - the project's open questions for the person.
 */
export function repairLine(task: Pick<Task, 'id' | 'status' | 'repair'>, open: ReadonlyArray<Pick<CoordinationMessage, 'taskId'>>): string | undefined {
  const note = task.repair?.note ?? ''
  if (note === '' || task.status === 'Done') return undefined
  return note === ASKED && !open.some(message => message.taskId === task.id) ? undefined : note
}

/** Notices that say the same thing about the same task or computer, shown as one row. */
export interface NoticeGroup<T> {
  /** The newest of them, which the row shows. */
  message: T
  /** All of them, the newest first: Done settles every one. */
  all: T[]
}

type Grouped = Pick<CoordinationMessage, 'taskId' | 'from' | 'text' | 'action' | 'ts'>

/** The same sentence with other numbers, such as "20 times" and "28 times", is the same news. */
const sameNews = (message: Grouped): string => [message.taskId ?? `computer:${message.from}`, message.action?.kind ?? '', message.text.replace(/\d+/g, '#').trim()].join('\u0000')

/**
 * Put together the notices that repeat each other, keeping the order of the first of each group.
 * A computer that reported the same trouble in three versions is one row, not three.
 */
export function groupNotices<T extends Grouped>(messages: readonly T[]): NoticeGroup<T>[] {
  const groups = new Map<string, NoticeGroup<T>>()
  for (const message of messages) {
    const key = sameNews(message)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { message, all: [message] })
    else {
      group.all.push(message)
      group.all.sort((a, b) => b.ts - a.ts)
      group.message = group.all[0]!
    }
  }
  return [...groups.values()]
}

/** How many tasks and computers the notices are about, such as "2 tasks · 1 computer". */
export function noticeSummary(messages: readonly Pick<CoordinationMessage, 'taskId' | 'from'>[]): string {
  const tasks = new Set(messages.flatMap(message => message.taskId === undefined ? [] : [message.taskId])).size
  const computers = new Set(messages.flatMap(message => message.taskId === undefined ? [message.from] : [])).size
  return [tasks > 0 ? `${tasks} ${tasks === 1 ? 'task' : 'tasks'}` : '', computers > 0 ? `${computers} ${computers === 1 ? 'computer' : 'computers'}` : ''].filter(Boolean).join(' · ')
}

