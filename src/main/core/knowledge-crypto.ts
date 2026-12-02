import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const HEADER = 'PerkOS encrypted note v1\n'
const NONCE_BYTES = 12
const TAG_BYTES = 16
export const NOTE_ID = /^[\w-]{1,80}$/

export function isEncryptedNote(content: string): boolean {
  return content.startsWith(HEADER)
}

function identityOf(line: string | undefined): [string, string] | undefined {
  if (line === undefined) return undefined
  try {
    const pair: unknown = JSON.parse(line)
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string'
      && typeof pair[1] === 'string' && NOTE_ID.test(pair[1])) return [pair[0], pair[1]]
  } catch { /* A malformed envelope has no usable identity. */ }
}

/** Only for finding a scope's files in the vault trash. Decryption verifies this identifier. */
export function encryptedNoteScope(content: string): string | undefined {
  if (!isEncryptedNote(content)) return undefined
  const end = content.indexOf('\n', HEADER.length)
  return end < 0 ? undefined : identityOf(content.slice(HEADER.length, end))?.[0]
}

function associatedData(scopeId: string, noteId: string): Buffer {
  return Buffer.from(JSON.stringify([HEADER, scopeId, noteId]))
}

export function encryptNote(key: Buffer, scopeId: string, noteId: string, content: string): string {
  if (!NOTE_ID.test(noteId)) throw new Error('Invalid note id.')
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(associatedData(scopeId, noteId))
  const encrypted = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()])
  return `${HEADER}${JSON.stringify([scopeId, noteId])}\n${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')}\n`
}

/** The envelope exposes the id for discovery. Authentication verifies it before returning any Markdown. */
export function decryptNote(key: Buffer, scopeId: string, content: string, expectedId?: string): { id: string; content: string } {
  try {
    if (!isEncryptedNote(content)) throw new Error()
    const [identity, encoded, end, ...extra] = content.slice(HEADER.length).split('\n')
    const pair = identityOf(identity)
    if (pair === undefined || pair[0] !== scopeId || (expectedId !== undefined && pair[1] !== expectedId)
      || encoded === undefined || end !== '' || extra.length !== 0) throw new Error()
    const [, id] = pair
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length < NONCE_BYTES + TAG_BYTES || bytes.toString('base64') !== encoded) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
    decipher.setAAD(associatedData(scopeId, id))
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
    const plain = Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()])
    return { id, content: plain.toString('utf8') }
  } catch {
    throw new Error('The encrypted knowledge note could not be authenticated.')
  }
}
