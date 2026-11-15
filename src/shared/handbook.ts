/**
 * Reading the handbook: its parts, which sections a question asks about, what Sparky is given for a turn, and
 * what the person reads. The text itself is in `handbook-text.ts`.
 *
 * Sparky always gets the first block. Of the sections he gets only those the question touches, so a small model
 * is not handed the whole book on every turn.
 *
 * A section is found by the words of the question: the ones its "Topics:" line names count most, the ones its own
 * text uses count too, and a word that many sections use counts for little. So "delete a note" finds Knowledge,
 * which is where a note is, and not every section that says "delete".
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
/** How much a question must say about a section to bring it: more than one passing word of its text. */
const ENOUGH = 1.5
/** A second section comes only when it answers nearly as much as the first. */
const NEARLY = 0.45
/** How far back a question that leans on an earlier one looks. */
const LOOK_BACK = 3

/**
 * @param text - the handbook as written: blocks that start with `### `, the first one being what always applies.
 * @returns its parts. A block with no topics is found only by the words of its own text.
 */
export function parseHandbook(text: string = HANDBOOK_TEXT): Handbook {
  const blocks = text.replace(/\r\n?/g, '\n').split(/^### /m).slice(1).map(block => {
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

let shipped: Handbook | undefined
/** @returns the handbook that comes with the app, read once. */
const theHandbook = (): Handbook => (shipped ??= parseHandbook())

/** Words that say nothing about what is asked. */
const EMPTY = new Set('a an the i me my mine you your it its is are was were be been am do does did done how what where why when which who whom can could should would will shall may might must to of in on at for from with without and or not no nor this that these those there here have has had get got getting use using used need needs want wants make made about any some all if then so but by as up out into over under again please help thing things one way just also more most very much many them they their we us our he she his her let lets tell say says show know see look like go going come put take give find try still yet only than too'.split(' '))

/** A word as it is compared: without the endings that change with number and tense. */
function stem(word: string): string {
  let base = word
  if (base.length > 4 && base.endsWith('ies')) base = `${base.slice(0, -3)}y`
  else if (base.length > 5 && base.endsWith('ing')) base = base.slice(0, -3)
  else if (base.length > 4 && base.endsWith('ed')) base = base.slice(0, -2)
  else if (base.length > 4 && base.endsWith('sses')) base = base.slice(0, -2)
  else if (base.length > 3 && base.endsWith('s') && !base.endsWith('ss')) base = base.slice(0, -1)
  // "stopped" and "planning" double the last letter.
  if (base.length > 3 && base.at(-1) === base.at(-2) && !/[aeiouls]/.test(base.at(-1) ?? '')) base = base.slice(0, -1)
  if (base.length > 4 && base.endsWith('e')) base = base.slice(0, -1)
  return base
}

/**
 * Words people use here in Spanish, by how they begin, and the handbook's word for each. The handbook is in
 * English and Sparky answers in the language he is written in: this is how a question in Spanish finds its section.
 */
const SPANISH: ReadonlyArray<readonly [string, string]> = [
  ['proyecto', 'project'], ['tarea', 'task'], ['tablero', 'board'], ['agente', 'agent'], ['modelo', 'model'], ['nota', 'note'],
  ['conocimiento', 'knowledge'], ['privacidad', 'privacy'], ['privad', 'private'], ['dato', 'data'], ['telefono', 'phone'], ['celular', 'phone'],
  ['movil', 'phone'], ['cuenta', 'account'], ['precio', 'price'], ['cuesta', 'cost'], ['costo', 'cost'], ['gratis', 'free'], ['pag', 'pay'],
  ['vincul', 'link'], ['enlaz', 'link'], ['conect', 'connect'], ['borr', 'delete'], ['elimin', 'delete'], ['computador', 'computer'],
  ['ordenador', 'computer'], ['configur', 'settings'], ['ajuste', 'settings'], ['voz', 'voice'], ['microfono', 'microphone'], ['dictad', 'dictation'],
  ['suscripcion', 'subscription'], ['llave', 'key'], ['clave', 'key'], ['escritorio', 'desk'], ['plantilla', 'template'], ['revis', 'review'],
  ['aprob', 'approve'], ['carpeta', 'folder'], ['archivo', 'file'], ['nube', 'cloud'], ['sesion', 'sign in'], ['equipo', 'team'], ['atajo', 'shortcut'],
  ['menu', 'menu'], ['deten', 'stop'], ['parar', 'stop'], ['limite', 'limit'], ['descarg', 'download'], ['negocio', 'business'], ['billetera', 'wallet'],
  ['sincroniz', 'sync'], ['fusion', 'merge'], ['invit', 'invite'], ['plan', 'plan'], ['empez', 'start'], ['inici', 'start'], ['respond', 'answer'],
]

/** A text as its words: lower case, without accents, with the handbook's word beside a Spanish one. */
function spoken(text: string): string[] {
  const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) ?? []
  return plain.flatMap(word => [word, ...SPANISH.filter(([begins]) => word.startsWith(begins)).flatMap(([, english]) => english.split(' '))])
}

/** A question as it is compared: without empty words, each word in its plain form. */
const wordsOf = (text: string): string[] => spoken(text).filter(word => !EMPTY.has(word)).map(stem)

/** Every word of a text in its plain form, empty ones too: a phrase such as "how much" is made of them. */
const lineOf = (text: string): string => ` ${spoken(text).map(stem).join(' ')} `

interface Indexed {
  section: HandbookSection
  /** The plain forms of its one-word topics. */
  named: Set<string>
  /** Its phrases, each as its words in plain form. */
  phrases: string[][]
  /** The plain forms of the words of its title and text. */
  said: Set<string>
}

interface Index {
  sections: Indexed[]
  /** How many sections name a word as a topic. */
  naming: (word: string) => number
  /** How rare a word is in the sections' text: 1 when one section says it, 0 when all do. */
  rare: (word: string) => number
}

const indexes = new WeakMap<Handbook, Index>()

/** What each section names and says, read once for a handbook. */
function indexOf(handbook: Handbook): Index {
  const kept = indexes.get(handbook)
  if (kept !== undefined) return kept
  const sections = handbook.sections.map(section => {
    const one = section.topics.filter(topic => !topic.includes(' '))
    return {
      section,
      named: new Set(one.flatMap(topic => wordsOf(topic))),
      phrases: section.topics.filter(topic => topic.includes(' ')).map(topic => spoken(topic).map(stem)),
      said: new Set(wordsOf(`${section.title} ${section.body}`)),
    }
  })
  const named = new Map<string, number>()
  const said = new Map<string, number>()
  for (const each of sections) {
    for (const word of each.named) named.set(word, (named.get(word) ?? 0) + 1)
    for (const word of each.said) said.set(word, (said.get(word) ?? 0) + 1)
  }
  const naming = (word: string): number => named.get(word) ?? 1
  // A word one section says counts in full; a word every section says counts for nothing.
  const rare = (word: string): number => Math.log(sections.length / (said.get(word) ?? sections.length)) / Math.log(sections.length)
  const made = { sections, naming, rare }
  indexes.set(handbook, made)
  return made
}

/**
 * @returns how much a section answers a question. A topic the section names counts three, shared among the
 *   sections that name it; a word of its text counts up to one, by how rare it is.
 */
function weight(each: Indexed, words: readonly string[], line: string, index: Index): number {
  let total = 0
  for (const word of new Set(words)) total += each.named.has(word) ? 3 / index.naming(word) : each.said.has(word) ? index.rare(word) : 0
  for (const phrase of each.phrases) if (line.includes(` ${phrase.join(' ')} `)) total += 3
  return total
}

/** @returns the sections a text touches by its own words, the closest first. */
function touched(handbook: Handbook, text: string): HandbookSection[] {
  const index = indexOf(handbook)
  const words = wordsOf(text)
  const line = lineOf(text)
  const ranked = index.sections
    .map((each, order) => ({ section: each.section, order, weight: weight(each, words, line, index) }))
    .filter(each => each.weight >= ENOUGH)
    .sort((one, other) => other.weight - one.weight || one.order - other.order)
  const best = ranked[0]?.weight ?? 0
  return ranked.filter(each => each.weight >= best * NEARLY).slice(0, MOST_SECTIONS).map(each => each.section)
}

/**
 * @param handbook - the handbook's parts.
 * @param asked - what the person wrote.
 * @param before - what they wrote before, the latest first, for a question that leans on an earlier one
 *   ("and how do I change it?").
 * @returns the sections the question touches, the closest first, at most two. None when it is about something else.
 */
export function sectionsFor(handbook: Handbook, asked: string, before: string | readonly string[] = []): HandbookSection[] {
  const now = touched(handbook, asked)
  if (now.length >= MOST_SECTIONS) return now
  // The room left goes to what the talk was about: the latest earlier message that was about the app.
  for (const earlier of (typeof before === 'string' ? [before] : before).slice(0, LOOK_BACK)) {
    const then = touched(handbook, earlier).filter(section => !now.includes(section))
    if (then.length > 0) return [...now, ...then].slice(0, MOST_SECTIONS)
  }
  return now
}

/**
 * What Sparky is given about the app for one turn.
 * @param asked - what the person wrote.
 * @param before - what they wrote before, the latest first.
 * @param room - the most characters to give. The block that always applies comes first; a section that does not
 *   fit is left out, the closest one last.
 * @returns the block that always applies, then the sections the question touches.
 */
export function handbookBrief(asked: string, before: string | readonly string[] = [], room = Infinity, handbook: Handbook = theHandbook()): string {
  if (handbook.always === '' || handbook.always.length > room) return ''
  const parts = [handbook.always]
  let used = handbook.always.length
  for (const section of sectionsFor(handbook, asked, before)) {
    const part = `About ${section.title.replace(/^\d+\.\s*/, '')}:\n${section.body}`
    if (used + part.length + 2 > room) continue
    parts.push(part)
    used += part.length + 2
  }
  return parts.join('\n\n')
}

/** @returns the handbook as the person reads it: every section, without the topics. */
export function handbookForReading(handbook: Handbook = theHandbook()): string {
  // Titles in bold: the screen that shows it reads bold and bullets, and takes the marks of headings away.
  return [handbook.always, ...handbook.sections.map(section => `**${section.title.replace(/^\d+\.\s*/, '')}**\n\n${section.body}`)].join('\n\n')
}
