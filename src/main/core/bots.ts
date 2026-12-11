/**
 * The `bots` service: the person's bots, kept in `<dataDir>/bots.json`.
 * The first start creates Sparky on the built-in local model so there is
 * always someone to talk to, even before anything else is installed.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import { readAgentAccess, type AgentAccessResult } from '../../shared/agent-access'
import { defaultAvatar, isAgentAvatar, SPARKY_AVATAR } from '../../shared/avatars'
import { COMMAND_REFUSAL_MS } from '../../shared/command-status'
import type { Bot, BotDraft, CommandOutcome } from '../../shared/contract'
import { lastRunModel, readRuntimeIdentity } from '../../shared/model'
import { copyNames } from '../../shared/sparky-proposal'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    bots: Bots
  }
  interface Events {
    /** The bot list changed. */
    'bots/changed'(bots: Bot[]): void
    'bots/accessChanged'(bot: Bot): void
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

const PROFILE_FIELDS = ['name', 'role', 'orgId', 'runtime', 'model', 'effort', 'codexAutoEffort', 'instructions', 'dailyTokens'] as const

function validProfileVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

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
  const denied = bot.commandDeniedUntil
  const commandDeniedUntil = typeof denied === 'object' && denied !== null
    ? Object.fromEntries(Object.entries(denied).filter(([, at]) => typeof at === 'number' && Number.isFinite(at) && at + COMMAND_REFUSAL_MS > Date.now())) : {}
  const accessCheck = readAgentAccess(bot.accessCheck)
  const codexAutoEffort = runtime === 'codex' && typeof bot.codexAutoEffort === 'boolean' ? bot.codexAutoEffort : undefined
  const profileVersion = validProfileVersion(bot.profileVersion) ? bot.profileVersion : 1
  return { id, name, role, avatar, profileVersion, ...(accessCheck && { accessCheck }), ...(bot.commandOutcome === 'ran' ? { commandOutcome: 'ran' as const } : {}), ...(Object.keys(commandDeniedUntil).length === 0 ? {} : { commandDeniedUntil }), ...(orgId === undefined ? {} : { orgId }), runtime, model, ...(typeof bot['effort'] === 'string' && bot['effort'] ? { effort: bot['effort'] } : {}), ...(codexAutoEffort === undefined ? {} : { codexAutoEffort }), ...(observedRuntime === undefined ? {} : { observedRuntime }), instructions: current, ...(dailyTokens === undefined ? {} : { dailyTokens }), createdAt }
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
    const saved: unknown[] = Array.isArray(stored) ? stored : []
    this.items = saved.map(readBot).filter((bot): bot is Bot => bot !== undefined)
    if (stored === null) {
      this.items = [{ ...clean(SPARKY), id: randomUUID(), createdAt: Date.now(), profileVersion: 1 }]
      this.persist()
      return
    }

    // A stored null marks an intentionally unscoped agent. Older agents that
    // predate businesses had no orgId field and still join the first business.
    const unscoped = new Set(saved.flatMap(value => {
      const fields = value as Record<string, unknown> | null
      return fields?.['orgId'] === null ? [fields['id']] : []
    }))
    const legacy = this.items.filter(bot => bot.orgId === undefined && !worksEverywhere(bot) && !unscoped.has(bot.id))
    if (legacy.length > 0) {
      const orgId = ctx.orgs.defaultOrg().id
      for (const bot of legacy) bot.orgId = orgId
    }
    if (legacy.length > 0 || saved.some(bot => {
      const fields = bot as Record<string, unknown> | null
      return !validProfileVersion(fields?.profileVersion) || !isAgentAvatar(fields?.['avatar']) || EARLIER_SPARKY_INSTRUCTIONS.has(String(fields?.['instructions']))
    })) this.persist()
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
   * @param options - omit the active business for an intentionally unscoped agent.
   * @returns the stored bot.
   */
  create(draft: BotDraft, options?: { unscoped: boolean }): Bot {
    const orgId = draft.orgId ?? (options?.unscoped ? undefined : this.ctx.orgs.active())
    if (orgId !== undefined && !this.ctx.orgs.has(orgId)) throw new Error('That business no longer exists.')
    const bot: Bot = { ...clean({ ...draft, orgId }), id: randomUUID(), createdAt: Date.now(), profileVersion: 1 }
    this.items.push(bot)
    this.save()
    this.ctx.emit('bots/accessChanged', bot)
    return bot
  }

  copy(id: string, names: unknown): Bot[] {
    const source = this.get(id)
    if (source === undefined) throw new Error('The source agent no longer exists on this computer.')
    const { id: _id, name: _name, createdAt: _created, observedRuntime: _observed,
      commandOutcome: _outcome, commandDeniedUntil: _denied, accessCheck: _access, ...settings } = source
    const copies = copyNames(names, this.items.map(bot => bot.name)).map(name => ({
      ...settings, name, id: randomUUID(), createdAt: Date.now(), profileVersion: 1,
    }))
    const items = [...this.items, ...copies]
    this.persist(items)
    this.items = items
    this.ctx.emit('bots/changed', this.list())
    for (const bot of copies) this.ctx.emit('bots/accessChanged', bot)
    return copies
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
    const next: Bot = { ...(current.runtime !== (patch.runtime ?? current.runtime) || current.commandOutcome === undefined ? {} : { commandOutcome: current.commandOutcome }), ...(current.runtime === (patch.runtime ?? current.runtime) && current.model === (patch.model ?? current.model) && current.effort === (patch.effort ?? current.effort) ? { observedRuntime: current.observedRuntime } : {}), ...(current.commandDeniedUntil === undefined ? {} : { commandDeniedUntil: current.commandDeniedUntil }), ...clean({ ...current, ...patch }), id: current.id, createdAt: current.createdAt }
    if (current.accessCheck !== undefined) next.accessCheck = current.accessCheck
    const changed = PROFILE_FIELDS.some(field => current[field] !== next[field])
    next.profileVersion = (current.profileVersion ?? 1) + (changed ? 1 : 0)
    const items = [...this.items]
    items[index] = next
    this.persist(items)
    this.items = items
    this.ctx.emit('bots/changed', this.list())
    if (current.runtime !== next.runtime || current.model !== next.model || current.effort !== next.effort
      || current.orgId !== next.orgId) this.ctx.emit('bots/accessChanged', next)
    return next
  }

  saveAccessCheck(id: string, result: AgentAccessResult): void {
    const bot = this.get(id)
    if (!bot) return
    bot.accessCheck = result
    if (result.passed.run) {
      bot.commandOutcome = 'ran'
      this.clearCommandRefusal(bot, result.projectId)
    }
    this.save()
  }

  observeCommand(id: string, outcome: CommandOutcome | undefined, projectId?: string, runtime?: string): void {
    const bot = this.get(id)
    if (!bot || (runtime !== undefined && bot.runtime !== runtime)) return
    if (outcome === 'ran') {
      if (!this.clearCommandRefusal(bot, projectId) && bot.commandOutcome === 'ran') return
      bot.commandOutcome = 'ran'
    } else {
      if (outcome === undefined && bot.commandOutcome === undefined) return
      if (outcome === 'denied' && projectId !== undefined) {
        const now = Date.now()
        bot.commandDeniedUntil = Object.fromEntries([
          ...Object.entries(bot.commandDeniedUntil ?? {}).filter(([, at]) => at + COMMAND_REFUSAL_MS > now),
          [projectId, now],
        ])
      }
      delete bot.commandOutcome
    }
    this.save()
  }

  private clearCommandRefusal(bot: Bot, projectId?: string): boolean {
    const refusals = bot.commandDeniedUntil
    if (refusals === undefined || (projectId !== undefined && !Object.hasOwn(refusals, projectId))) return false
    const remaining = projectId === undefined ? {} : Object.fromEntries(Object.entries(refusals).filter(([id]) => id !== projectId))
    if (Object.keys(remaining).length === 0) delete bot.commandDeniedUntil
    else bot.commandDeniedUntil = remaining
    return true
  }

  observe(agent: Bot, identity: NonNullable<Bot['observedRuntime']>): void {
    const bot = this.get(agent.id)
    if (!bot || bot.runtime !== agent.runtime || bot.model !== agent.model || bot.effort !== agent.effort
      || bot.codexAutoEffort !== agent.codexAutoEffort) return
    if (!lastRunModel({ runtime: bot.runtime, observedRuntime: identity }) && lastRunModel(bot)) return
    if (JSON.stringify(bot.observedRuntime) === JSON.stringify(identity)) return
    bot.observedRuntime = identity
    this.save()
  }

  /** @param id - bot id to delete. */
  remove(id: string): void {
    this.items = this.items.filter(bot => bot.id !== id)
    this.save()
  }

  private persist(items = this.items): void {
    writeJson(this.file, items.map(bot => bot.orgId === undefined && !worksEverywhere(bot) ? { ...bot, orgId: null } : bot))
  }

  private save(): void {
    this.persist()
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
    ...(draft.runtime === 'codex' && typeof draft.codexAutoEffort === 'boolean' ? { codexAutoEffort: draft.codexAutoEffort } : {}),
    instructions: draft.instructions.trim().slice(0, 8000),
    // A daily limit of zero or none removes it.
    ...(typeof draft.dailyTokens === 'number' && Number.isFinite(draft.dailyTokens) && draft.dailyTokens > 0 ? { dailyTokens: Math.floor(draft.dailyTokens) } : {}),
  }
}
