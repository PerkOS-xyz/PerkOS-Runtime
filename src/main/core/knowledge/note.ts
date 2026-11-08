/**
 * One knowledge note as a Markdown file: a small frontmatter block the app
 * reads and keeps (`perkos-id`, `category`, `source`, `updated`; any other
 * key the person or Obsidian added stays as it was), then the text.
 */

/** A note's file split into its frontmatter lines and its text. */
export interface ParsedNote {
  /** Keys in the order they appeared; values as written, without quotes. */
  fields: Map<string, string>
  body: string
}

const FENCE = '---'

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
  for (const line of text.slice(FENCE.length + 1, end).split(/\r?\n/)) {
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
export function excerptOf(body: string, length = 160): string {
  const line = body.split(/\r?\n/).map(each => each.trim()).find(each => each !== '' && !each.startsWith('#') && each !== FENCE) ?? ''
  const plain = line.replace(/^[-*>]\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\[\[([^\]|]+)(\|[^\]]+)?\]\]/g, '$1')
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

/** Text that looks like a key, a token or a password: it belongs in Settings, never in a note that may travel. */
const SECRETS = [
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
]

/**
 * @param text - what would be written.
 * @returns whether it looks like it carries a key, a token or a private key.
 */
export function looksSecret(text: string): boolean {
  return SECRETS.some(pattern => pattern.test(text))
}
