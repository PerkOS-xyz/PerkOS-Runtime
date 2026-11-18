/**
 * The `profile` service: who uses this app, kept in `<dataDir>/profile.json`.
 * There is no account; the name labels the person in the window and is what
 * Sparky calls them, and it starts as the computer account's name.
 *
 * It also remembers whether the person was asked, the first time the app opened, what to call themselves and
 * this computer. A data folder that was already in use before that question existed counts as asked: its owner
 * changes the names in Settings.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Profile } from '../../shared/contract'
import { type NoticePrefs, noticePrefs } from '../../shared/notice-prefs'
import { NO_NAME } from '../../shared/sparky-knows'
import { field } from './json'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    profile: ProfileService
  }
  interface Events {
    'notices/prefs'(): void
  }
}

export interface ProfileConfig {
  dataDir: string
  /** The name to start with, such as the computer account's name. As a function it is asked only when no name is kept. */
  defaultName: string | (() => string)
}

/** Files a data folder holds once the app has run in it. */
const IN_USE = ['node.json', 'bots.json'] as const

export class ProfileService extends Service {
  private readonly file: string
  private current: Profile
  private prefs: NoticePrefs
  /** Whether the person ever changed the notice kinds; only then are they written. */
  private prefsSet: boolean

  constructor(ctx: Context, config: ProfileConfig) {
    super(ctx, 'profile')
    this.file = join(config.dataDir, 'profile.json')
    const stored = readJson(this.file, {})
    const name = field(stored, 'name')
    const asked = field(stored, 'introduced')
    // Decided once, the first time this version starts, and kept: a folder that already holds this computer's
    // identity or its agents was in use before, and a new one was not. This service starts before those are written.
    const introduced = typeof asked === 'boolean' ? asked : IN_USE.some(file => existsSync(join(config.dataDir, file)))
    const start = (): string => (typeof config.defaultName === 'function' ? config.defaultName() : config.defaultName).trim()
    this.current = { name: typeof name === 'string' && name.trim() !== '' ? name : start() || NO_NAME, introduced }
    this.prefsSet = field(stored, 'notices') !== undefined
    this.prefs = noticePrefs(field(stored, 'notices'))
    if (typeof asked !== 'boolean') writeJson(this.file, { ...(typeof name === 'string' && name.trim() !== '' ? { name } : {}), introduced })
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
    // Being asked happens once: it never goes back to not asked.
    this.current = { ...this.current, ...(name === undefined ? {} : { name }), ...(patch.introduced === true ? { introduced: true } : {}) }
    this.save()
    return this.get()
  }

  /** @returns which kinds of system notice are on. */
  noticePrefs(): NoticePrefs {
    return { ...this.prefs }
  }

  /**
   * @param patch - kinds to turn on or off.
   * @returns the stored prefs.
   */
  setNoticePrefs(patch: Partial<NoticePrefs>): NoticePrefs {
    this.prefs = noticePrefs({ ...this.prefs, ...patch })
    this.prefsSet = true
    this.save()
    this.ctx.emit('notices/prefs')
    return this.noticePrefs()
  }

  private save(): void {
    writeJson(this.file, { ...this.current, ...(this.prefsSet ? { notices: this.prefs } : {}) })
  }
}
