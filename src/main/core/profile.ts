/**
 * The `profile` service: who uses this app, kept in `<dataDir>/profile.json`.
 * There is no account; the name only labels the person in the window, and it
 * starts as the computer account's name.
 */
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Profile } from '../../shared/contract'
import { field } from './json'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    profile: ProfileService
  }
}

export interface ProfileConfig {
  dataDir: string
  /** The name to start with, such as the computer account's name. */
  defaultName: string
}

export class ProfileService extends Service {
  private readonly file: string
  private current: Profile

  constructor(ctx: Context, config: ProfileConfig) {
    super(ctx, 'profile')
    this.file = join(config.dataDir, 'profile.json')
    const name = field(readJson(this.file, {}), 'name')
    this.current = { name: typeof name === 'string' && name.trim() !== '' ? name : config.defaultName.trim() || 'You' }
  }

  /** @returns the person's profile. */
  get(): Profile {
    return { ...this.current }
  }

  /**
   * @param patch - fields to change.
   * @returns the stored profile.
   */
  update(patch: Partial<Profile>): Profile {
    const name = patch.name?.trim().slice(0, 60)
    if (name !== undefined && name === '') throw new Error('Your name cannot be empty.')
    this.current = { ...this.current, ...(name === undefined ? {} : { name }) }
    writeJson(this.file, this.current)
    return this.get()
  }
}
