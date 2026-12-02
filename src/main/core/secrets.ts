/**
 * The `secrets` service: API keys and tokens, encrypted with the operating
 * system's keychain and kept in `<dataDir>/secrets.json`. Only the core reads
 * them; no secret is ever sent to a window or written to a log.
 */
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    secrets: Secrets
  }
}

/** Encrypts with the system keychain. Electron's `safeStorage` in the app; a fake in tests. */
export interface SecretBox {
  /** Identifies a backend whose wrapping key is stored with the data. */
  readonly protection?: 'same-disk'
  /** False when this computer has no keychain to encrypt with. */
  available(): Promise<boolean>
  encrypt(plain: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<string>
}

export interface SecretsConfig {
  dataDir: string
  box: SecretBox
}

export class Secrets extends Service {
  private readonly file: string
  private readonly box: SecretBox
  private sealed: Map<string, string>

  constructor(ctx: Context, config: SecretsConfig) {
    super(ctx, 'secrets')
    this.file = join(config.dataDir, 'secrets.json')
    this.box = config.box
    const stored = readJson(this.file, {})
    const entries = typeof stored === 'object' && stored !== null ? Object.entries(stored) : []
    this.sealed = new Map(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  }

  storesKeyOnSameDisk(): boolean { return this.box.protection === 'same-disk' }

  available(): Promise<boolean> { return this.box.available() }

  /** Whether a secret is stored, even if the keychain cannot currently decrypt it. */
  has(ref: string): boolean { return this.sealed.has(ref) }

  /**
   * @param ref - the secret's name, such as `connection/groq`.
   * @returns the secret, or undefined when none is stored or the keychain cannot open it.
   */
  async get(ref: string): Promise<string | undefined> {
    const sealed = this.sealed.get(ref)
    if (sealed === undefined) return undefined
    try {
      return await this.box.decrypt(Buffer.from(sealed, 'base64'))
    } catch {
      // The keychain entry changed or is gone: the secret is unreadable, so it counts as missing.
      return undefined
    }
  }

  /**
   * Encrypt and keep a secret.
   * @param ref - the secret's name.
   * @param value - the secret.
   */
  async set(ref: string, value: string): Promise<void> {
    if (!(await this.available())) {
      throw new Error('This computer has no system keychain, so the key cannot be kept safely here.')
    }
    const encrypted = await this.box.encrypt(value)
    const next = new Map(this.sealed).set(ref, encrypted.toString('base64'))
    this.save(next)
  }

  /** @param ref - the secret to delete. Deleting a missing secret does nothing. */
  delete(ref: string): void {
    if (!this.sealed.has(ref)) return
    const next = new Map(this.sealed)
    next.delete(ref)
    this.save(next)
  }

  private save(next: Map<string, string>): void {
    writeJson(this.file, Object.fromEntries(next))
    this.sealed = next
  }
}
