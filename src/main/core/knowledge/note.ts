/**
 * One knowledge note as a Markdown file: a small frontmatter block the app
 * reads and keeps (`perkos-id`, `category`, `source`, `updated`; any other
 * key the person or Obsidian added stays as it was), then the text.
 */
import { looksSecret as secretReason } from '../../../shared/knowledge-scan'

/** A note's file split into its frontmatter lines and its text. */
export interface ParsedNote {
  /** Keys in the order they appeared; values as written, without quotes. */
  fields: Map<string, string>
  body: string
}

const FENCE = '---'

/** Give a legacy Markdown file a stable id while preserving its frontmatter and body. */
export function withNoteId(content: string, id: string): string {
  const heading = /^(?:\uFEFF)?---\r?\n/.exec(content)?.[0]
  const end = heading === undefined ? -1 : content.indexOf('\n---', heading.length - 1)
  const field = 'perkos-id: ' + id
  if (heading === undefined || end < 0) {
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : ''
    const eol = content.includes('\r\n') ? '\r\n' : '\n'
    return bom + [FENCE, field, FENCE, content.slice(bom.length)].join(eol)
  }
  const eol = heading.endsWith('\r\n') ? '\r\n' : '\n'
  const frontmatter = content.slice(heading.length, end + 1).replace(/^perkos-id:.*(?:\r?\n|$)/gm, '')
  return heading + frontmatter + field + eol + content.slice(end + 1)
}

/**
 * @param content - the whole file.
 * @returns its frontmatter keys and its text. A file without frontmatter is all text.
 */
export function parseNote(content: string): ParsedNote {
  const fields = new Map<string, string>()
  const text = content.replace(/^﻿/, '')
  if (!text.startsWith(`${FENCE}\n`) && !text.startsWith(`${FENCE}\r\n`)) return { fields, body: text }
  const end = text.indexOf(`\n${FENCE}`, FENCE.length)
  if (end < 0) return { fields, body: text }
  for (const line of text.slice(FENCE.length + 1, end).replace(/\r$/, '').split(/\r?\n/)) {
    const match = /^([\w-]+):\s*(.*)$/.exec(line)
    if (match === null) continue
    const raw = (match[2] ?? '').trim()
    fields.set(match[1] ?? '', /^(["']).*\1$/.test(raw) ? raw.slice(1, -1) : raw)
  }
  const after = text.indexOf('\n', end + FENCE.length + 1)
  return { fields, body: after < 0 ? '' : text.slice(after + 1) }
}

/** A frontmatter value as YAML reads it back: quoted when it could be read as something else. */
function yamlValue(value: string): string {
  return value === '' || /^[\s\-?:,[\]{}#&*!|>'"%@`]|: | #|\s$/.test(value) || /^(true|false|null|yes|no|~|\d[\d.:-]*)$/i.test(value)
    ? JSON.stringify(value)
    : value
}

/**
 * @param note - frontmatter keys and text.
 * @returns the file, frontmatter first.
 */
export function formatNote(note: ParsedNote): string {
  if (note.fields.size === 0) return note.body
  const lines = [...note.fields].map(([key, value]) => `${key}: ${yamlValue(value)}`)
  return `${FENCE}\n${lines.join('\n')}\n${FENCE}\n${note.body}`
}

/**
 * @param body - a note's text.
 * @returns its first line of plain text, shortened: what a list shows under the title.
 */
export function excerptOf(body: string, length = 160, mask?: (text: string) => string): string {
  const line = body.split(/\r?\n/).map(each => each.trim()).find(each => each !== '' && !each.startsWith('#') && each !== FENCE) ?? ''
  const excerpt = line.replace(/^[-*>]\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\[\[([^\]|]+)(\|[^\]]+)?\]\]/g, '$1')
  const plain = mask?.(excerpt) ?? excerpt
  return plain.length > length ? `${plain.slice(0, length - 1).trimEnd()}…` : plain
}

/**
 * @param title - what the person or an agent called the note.
 * @returns a file name every system accepts, without the extension.
 */
export function fileTitle(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 80).trim()
  return clean === '' ? 'Untitled' : clean
}

/** Boolean form for callers that only need to know whether a secret was found. */
export function looksSecret(text: string): boolean {
  return secretReason(text) !== undefined
}
