/**
 * Reading the handbook: its parts, which sections a question asks about, what Sparky is given for a turn, and
 * what the person reads. The text itself is in `handbook-text.ts`.
 *
 * Sparky always gets the first block. Of the sections he gets only those the question touches, so a small model
 * is not handed the whole book on every turn.
 */
import { HANDBOOK_TEXT } from './handbook-text'

export interface HandbookSection {
  /** As written, such as "3. Projects and the board". */
  title: string
  /** Words and short phrases of a question that this section answers, in lower case. */
  topics: string[]
  /** The section without its title and its topics. */
  body: string
}

export interface Handbook {
  /** What Sparky is told on every turn. */
  always: string
  sections: HandbookSection[]
}

/** How many sections one question brings at most. */
const MOST_SECTIONS = 2

/**
 * @param text - the handbook as written: blocks that start with `### `, the first one being what always applies.
 * @returns its parts. A block with no topics is never chosen by a question.
 */
export function parseHandbook(text: string = HANDBOOK_TEXT): Handbook {
  const blocks = text.split(/^### /m).slice(1).map(block => {
    const [title = '', ...rest] = block.split('\n')
    const topics = rest.find(line => line.startsWith('Topics:'))
    return {
      title: title.trim(),
      topics: (topics ?? '').replace('Topics:', '').split(',').map(topic => topic.trim().toLowerCase()).filter(topic => topic !== ''),
      body: rest.filter(line => !line.startsWith('Topics:')).join('\n').trim(),
    }
  })
  const [first, ...sections] = blocks
  return { always: first?.body ?? '', sections }
}

/** A question as it is compared: lower case, without accents, as words. */
const wordsOf = (text: string): string[] => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) ?? []

/** The forms a topic's word is asked in: "link" is also "links", "linked" and "linking". */
const formsOf = (word: string): string[] => {
  const stem = word.endsWith('e') ? word.slice(0, -1) : word
  return [word, `${word}s`, `${word}es`, `${stem}ed`, `${stem}ing`, ...(word.endsWith('y') ? [`${word.slice(0, -1)}ies`] : [])]
}

/** @returns how much a section answers a question: one for each of its topics the question holds, two for a phrase. */
function weight(section: HandbookSection, words: readonly string[]): number {
  const said = new Set(words)
  const line = ` ${words.join(' ')} `
  let total = 0
  for (const topic of section.topics) {
    if (topic.includes(' ')) { if (line.includes(` ${topic} `)) total += 2 } else if (formsOf(topic).some(form => said.has(form))) total += 1
  }
  return total
}

/**
 * @param handbook - the handbook's parts.
 * @param asked - what the person wrote.
 * @param before - what they wrote just before, for a question that only makes sense after it ("and how do I change it?").
 * @returns the sections the question touches, the closest first, at most two. None when it is about something else.
 */
export function sectionsFor(handbook: Handbook, asked: string, before = ''): HandbookSection[] {
  const pick = (text: string): HandbookSection[] => {
    const words = wordsOf(text)
    return handbook.sections
      .map((section, order) => ({ section, order, weight: weight(section, words) }))
      .filter(each => each.weight > 0)
      .sort((one, other) => other.weight - one.weight || one.order - other.order)
      .slice(0, MOST_SECTIONS)
      .map(each => each.section)
  }
  const now = pick(asked)
  return now.length > 0 ? now : pick(before)
}

/**
 * What Sparky is given about the app for one turn.
 * @param asked - what the person wrote.
 * @param before - what they wrote just before.
 * @returns the block that always applies, then the sections the question touches.
 */
export function handbookBrief(asked: string, before = '', handbook: Handbook = parseHandbook()): string {
  if (handbook.always === '') return ''
  return [handbook.always, ...sectionsFor(handbook, asked, before).map(section => `About ${section.title.replace(/^\d+\.\s*/, '')}:\n${section.body}`)].join('\n\n')
}

/** @returns the handbook as the person reads it: every section, without the topics. */
export function handbookForReading(handbook: Handbook = parseHandbook()): string {
  // Titles in bold: the screen that shows it reads bold and bullets, and takes the marks of headings away.
  return [handbook.always, ...handbook.sections.map(section => `**${section.title.replace(/^\d+\.\s*/, '')}**\n\n${section.body}`)].join('\n\n')
}
