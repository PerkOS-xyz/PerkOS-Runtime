/**
 * A key box for a computer with no keychain, such as a Linux server running
 * `perkos serve`: AES-256-GCM with a random key kept in `<dataDir>/.secret-key`
 * (readable by this account only). It keeps keys out of plain sight in the
 * data folder, but anyone who can read that folder as this account can read
 * them; the app's own window uses the system keychain instead.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretBox } from './secrets'

function keyOf(dataDir: string): Buffer {
  const file = join(dataDir, '.secret-key')
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, randomBytes(32), { mode: 0o600 })
  }
  chmodSync(file, 0o600)
  const key = readFileSync(file)
  if (key.length !== 32) throw new Error(`${file} is not a PerkOS key. Move it away and start again.`)
  return key
}

/**
 * @param dataDir - the data folder that holds the key file.
 * @returns a box that encrypts with the key file.
 */
export function fileBox(dataDir: string): SecretBox {
  const key = keyOf(dataDir)
  return {
    protection: 'same-disk',
    available: async () => true,
    encrypt: async plain => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const sealed = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), sealed])
    },
    decrypt: async data => {
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}
