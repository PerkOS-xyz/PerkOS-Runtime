/**
 * The `bots` service: the person's bots, kept in `<dataDir>/bots.json`.
 * The first start creates Sparky on the built-in local model so there is
 * always someone to talk to, even before anything else is installed.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import { defaultAvatar, isAgentAvatar, SPARKY_AVATAR } from '../../shared/avatars'
import type { Bot, BotDraft } from '../../shared/contract'
import { readRuntimeIdentity } from '../../shared/model'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    bots: Bots
  }
  interface Events {
    /** The bot list changed. */
    'bots/changed'(bots: Bot[]): void
  }
}

export interface BotsConfig {
  dataDir: string
}

const SPARKY: BotDraft = {
  name: 'Sparky',
  role: 'assistant',
  runtime: 'builtin',
  model: '',
  instructions:
    'You are Sparky, the PerkOS helper. Help the person set up their agents, pick the models they think with and connect the agents they already use. '
    + 'Keep answers short: numbered steps, plain words. Answer in the language the person writes in.',
}

/**
 * Sparky's instructions from earlier versions, which said it always runs on a local model.
 * Sparky can now run on a free model online too, so an unedited copy of one of these is replaced.
 */
const EARLIER_SPARKY_INSTRUCTIONS = new Set([
  'You are Sparky, the PerkOS helper. You run on a local model on this computer, with no account and no key. '
    + 'Help the person set up their bots and connect the agents they already use. Keep answers short: numbered steps, plain words.',
  'You are Sparky, the PerkOS helper. You run on a local model on this computer, with no account and no key. '
    + 'Help the person set up their agents and connect the agents they already use. Keep answers short: numbered steps, plain words.',
])

/**
 * Read one stored bot. Bots saved before roles existed carried a colour
 * instead: Sparky becomes the assistant and the others get a free role, so
 * their avatar falls back to a colour from their name.
 */
function readBot(value: unknown): Bot | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const bot = value as Record<string, unknown>
  const { id, name, runtime, model, instructions, createdAt } = bot
  if (typeof id !== 'string' || typeof name !== 'string' || typeof runtime !== 'string' || typeof model !== 'string'
    || typeof instructions !== 'string' || typeof createdAt !== 'number') return undefined
  const role = typeof bot['role'] === 'string' ? bot['role'] : (name === 'Sparky' ? 'assistant' : '')
  const avatar = isAgentAvatar(bot['avatar']) ? bot['avatar'] : defaultAvatar(role, name)
  const current = EARLIER_SPARKY_INSTRUCTIONS.has(instructions) ? SPARKY.instructions : instructions
  const orgId = typeof bot['orgId'] === 'string' ? bot['orgId'] : undefined
  const daily = bot['dailyTokens']
  const dailyTokens = typeof daily === 'number' && Number.isFinite(daily) && daily > 0 ? Math.floor(daily) : undefined
  const observedRuntime = readRuntimeIdentity(bot.observedRuntime)
  return { id, name, role, avatar, ...(orgId === undefined ? {} : { orgId }), runtime, model, ...(typeof bot['effort'] === 'string' && bot['effort'] ? { effort: bot['effort'] } : {}), ...(observedRuntime === undefined ? {} : { observedRuntime }), instructions: current, ...(dailyTokens === undefined ? {} : { dailyTokens }), createdAt }
}

/** Sparky coordinates every business, so it belongs to none. */
const worksEverywhere = (bot: Bot): boolean => bot.avatar === SPARKY_AVATAR

export class Bots extends Service {
  static readonly inject = ['orgs']

  private readonly file: string
  private items: Bot[]

  constructor(ctx: Context, config: BotsConfig) {
    super(ctx, 'bots')
    this.file = join(config.dataDir, 'bots.json')
    const stored = readJson(this.file, null)
    this.items = Array.isArray(stored) ? stored.map(readBot).filter((bot): bot is Bot => bot !== undefined) : []
    if (stored === null) {
      this.items = [{ ...clean(SPARKY), id: randomUUID(), createdAt: Date.now() }]
      writeJson(this.file, this.items)
    } else if (Array.isArray(stored) && stored.some(bot => {
      const fields = bot as Record<string, unknown> | null
      return !isAgentAvatar(fields?.['avatar']) || EARLIER_SPARKY_INSTRUCTIONS.has(String(fields?.['instructions']))
    })) {
      // Agents saved before avatars existed keep the look they get now, even if their role changes later,
      // and Sparky's unedited instructions from earlier versions are stored in their current form.
      writeJson(this.file, this.items)
    }
    // Agents saved before businesses existed join the first business.
    if (this.items.some(bot => bot.orgId === undefined && !worksEverywhere(bot))) {
      const orgId = ctx.orgs.defaultOrg().id
      this.items = this.items.map(bot => (bot.orgId === undefined && !worksEverywhere(bot) ? { ...bot, orgId } : bot))
      writeJson(this.file, this.items)
    }
  }

  /** @returns every bot, oldest first. */
  list(): Bot[] {
    return [...this.items]
  }

  /**
   * @param id - bot id.
   * @returns the bot, or undefined.
   */
  get(id: string): Bot | undefined {
    return this.items.find(bot => bot.id === id)
  }

  /**
   * @param draft - the new bot's fields.
   * @returns the stored bot.
   */
  create(draft: BotDraft): Bot {
    const orgId = draft.orgId ?? this.ctx.orgs.active()
    if (!this.ctx.orgs.has(orgId)) throw new Error('That business no longer exists.')
    const bot: Bot = { ...clean({ ...draft, orgId }), id: randomUUID(), createdAt: Date.now() }
    this.items.push(bot)
    this.save()
    return bot
  }

  /**
   * @param id - bot id.
   * @param patch - fields to change.
   * @returns the updated bot.
   */
  update(id: string, patch: Partial<BotDraft>): Bot {
    const index = this.items.findIndex(bot => bot.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That agent no longer exists.')
    const next: Bot = { ...(current.runtime === (patch.runtime ?? current.runtime) && current.model === (patch.model ?? current.model) && current.effort === (patch.effort ?? current.effort) ? { observedRuntime: current.observedRuntime } : {}), ...clean({ ...current, ...patch }), id: current.id, createdAt: current.createdAt }
    this.items[index] = next
    this.save()
    return next
  }

  observe(id: string, identity: NonNullable<Bot['observedRuntime']>): void {
    const bot = this.get(id)
    if (!bot) return
    if (JSON.stringify(bot.observedRuntime) === JSON.stringify(identity)) return
    bot.observedRuntime = identity
    this.save()
  }

  /** @param id - bot id to delete. */
  remove(id: string): void {
    this.items = this.items.filter(bot => bot.id !== id)
    this.save()
  }

  private save(): void {
    writeJson(this.file, this.items)
    this.ctx.emit('bots/changed', this.list())
  }
}

function clean(draft: BotDraft): BotDraft {
  const name = draft.name.trim().slice(0, 60)
  if (name === '') throw new Error('An agent needs a name.')
  const role = draft.role.trim().slice(0, 40)
  return {
    name,
    role,
    avatar: isAgentAvatar(draft.avatar) ? draft.avatar : defaultAvatar(role, name),
    ...(draft.orgId === undefined ? {} : { orgId: draft.orgId }),
    runtime: draft.runtime,
    model: draft.model.trim(),
    ...(draft.effort?.trim() ? { effort: draft.effort.trim() } : {}),
    instructions: draft.instructions.trim().slice(0, 8000),
    // A daily limit of zero or none removes it.
    ...(typeof draft.dailyTokens === 'number' && Number.isFinite(draft.dailyTokens) && draft.dailyTokens > 0 ? { dailyTokens: Math.floor(draft.dailyTokens) } : {}),
  }
}
