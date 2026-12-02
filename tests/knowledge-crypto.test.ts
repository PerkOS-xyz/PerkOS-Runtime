import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { decryptNote, encryptNote } from '../src/main/core/knowledge-crypto'

const key = randomBytes(32)
const scope = 'project:orchard'
const id = 'fruit'
const body = '---\nperkos-id: fruit\ncategory: Plans\n---\nCosecha de otoño 🍎\n'

it('encrypts the whole Markdown document with a fresh nonce on every write', () => {
  const first = encryptNote(key, scope, id, body)
  const second = encryptNote(key, scope, id, body)
  const nonce = (file: string) => Buffer.from(file.split('\n')[2]!, 'base64').subarray(0, 12)
  expect(nonce(first)).not.toEqual(nonce(second))
  expect(first).not.toContain('category: Plans')
  expect(first).not.toContain('Cosecha')
  expect(decryptNote(key, scope, first, id)).toEqual({ id, content: body })
  expect(decryptNote(key, scope, second, id)).toEqual({ id, content: body })
})

it('authenticates both identifiers and rejects changes to the encrypted bytes', () => {
  const file = encryptNote(key, scope, id, body)
  const [header, identity, payload] = file.split('\n')
  const bytes = Buffer.from(payload!, 'base64')
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
  expect(() => decryptNote(key, scope, file, 'other-note')).toThrow('could not be authenticated')
  expect(() => decryptNote(key, 'project:other', file, id)).toThrow('could not be authenticated')
  expect(() => decryptNote(key, 'project:other', file.replace('"project:orchard"', '"project:other"'), id)).toThrow('could not be authenticated')
  expect(() => decryptNote(key, scope, file.replace('"fruit"', '"other-note"'))).toThrow('could not be authenticated')
  expect(() => decryptNote(key, scope, [header, identity, bytes.toString('base64'), ''].join('\n'))).toThrow('could not be authenticated')
  expect(() => decryptNote(randomBytes(32), scope, file, id)).toThrow('could not be authenticated')
})
