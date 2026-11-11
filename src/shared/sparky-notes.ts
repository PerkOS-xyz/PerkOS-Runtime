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
  return trimmed === '' ? '' : trimmed[0]!.toUpperCase() + trimmed.slice(1)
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
