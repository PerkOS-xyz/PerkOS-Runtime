/**
 * The keys the engine's model layer asks for, held in memory only. Runtimes
 * hand a key over for each turn; it never reaches a file or the process
 * environment, so the agent's own shell cannot read it.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  type CredentialInfo,
  type CredentialKey,
  CredentialProvider,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'

export class EngineCredentials extends CredentialProvider {
  private readonly keys = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx)
  }

  /**
   * Hold a key for a reference, replacing any earlier one.
   * @param ref - the reference a route names.
   * @param value - the key.
   */
  hold(ref: string, value: string): void {
    this.keys.set(ref, value)
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.keys.get(ref)
    return value === undefined ? undefined : { value, source: 'perkos' }
  }

  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    return { configured: this.keys.has(ref), writable: false } as CredentialInfo
  }

  async set(): Promise<void> {
    throw new Error('Keys are managed in PerkOS Runtime settings.')
  }

  async unset(): Promise<void> {
    throw new Error('Keys are managed in PerkOS Runtime settings.')
  }

  async readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return undefined
  }

  async describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return { configured: false, writable: false }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return []
  }

  async modifyRecord(): Promise<CredentialRecord | undefined> {
    throw new Error('Sign-ins are managed in PerkOS Runtime settings.')
  }

  async deleteRecord(): Promise<void> {
    // Nothing is stored here.
  }
}
