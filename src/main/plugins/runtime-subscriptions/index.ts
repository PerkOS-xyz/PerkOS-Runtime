/**
 * Subscriptions through the person's own CLI: Claude Code (Claude plan), Codex
 * (ChatGPT plan) and Grok (SuperGrok or X Premium). Each one runs the vendor's
 * binary as the person installed and signed in to it; signing in is the
 * vendor's own login command. The app never reads, stores or forwards the
 * vendor's tokens.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { cliLines, findCli, runCli } from '../../core/cli'
import { readJson, writeJson } from '../../core/store'
import type { BotRuntime, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { type Account, type LoginPrompt, needsUpdate, type ReadState, readLogin, type Vendor, VENDORS } from './vendors'

export const name = 'runtime-subscriptions'
export const inject = ['runtimes']

export interface Config {
  /** The app's data folder; the CLIs run in an empty `<dataDir>/workspace`, away from the person's files. */
  dataDir: string
  /** The vendors to offer; all of them when absent. */
  vendors?: readonly Vendor[]
  /** Opens a sign-in page in the person's browser, for logins that only print one. */
  openUrl?: (url: string) => void
}

/** How long a sign-in check is reused, since each one starts the vendor's CLI. */
const ACCOUNT_TTL_MS = 30_000
/** How long the vendor's login may wait for the browser before it is stopped. */
const LOGIN_TIMEOUT_MS = 10 * 60_000

/**
 * One prompt from the conversation: CLIs answer one message at a time, so the earlier turns come along as a transcript.
 * @param request - the turn.
 * @returns the prompt text.
 */
export function promptOf(request: Pick<RuntimeChatRequest, 'bot' | 'messages'>): string {
  const last = request.messages.at(-1)?.content ?? ''
  const earlier = request.messages.slice(0, -1)
  if (earlier.length === 0) return last
  const lines = earlier.map(message => `${message.role === 'user' ? 'Person' : request.bot.name}: ${message.content}`)
  return `The conversation so far:\n\n${lines.join('\n\n')}\n\nThe person now says:\n\n${last}`
}

/** Which subscriptions the person disconnected from this app, kept in `<dataDir>/subscriptions.json`. */
class Disconnected {
  private readonly ids: Set<string>

  constructor(private readonly file: string) {
    const stored = readJson(file, {})
    const list = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>)['disconnected'] : undefined
    this.ids = new Set(Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [])
  }

  has(id: string): boolean {
    return this.ids.has(id)
  }

  set(id: string, disconnected: boolean): void {
    if (disconnected) this.ids.add(id)
    else this.ids.delete(id)
    writeJson(this.file, { disconnected: [...this.ids] })
  }
}

class SubscriptionRuntime implements BotRuntime {
  readonly id: string
  private cached: { at: number; account: Account } | undefined
  private login: ChildProcess | undefined
  private prompt: LoginPrompt = {}
  private loginError: string | undefined
  /** The vendor's last word that its CLI must be updated, until an update runs. */
  private outdated: string | undefined
  private updating = false

  constructor(
    private readonly vendor: Vendor,
    private readonly workspace: string,
    private readonly onChange: () => void,
    private readonly openUrl: ((url: string) => void) | undefined,
    private readonly disconnected: Disconnected,
  ) {
    this.id = vendor.id
  }

  private async account(binary: string): Promise<Account> {
    if (this.cached !== undefined && Date.now() - this.cached.at < ACCOUNT_TTL_MS) return this.cached.account
    const account = await this.vendor.account(binary).catch(() => ({ signedIn: false, detail: '', models: [], defaultModel: '' }))
    this.cached = { at: Date.now(), account }
    return account
  }

  async status(): Promise<RuntimeStatus> {
    const { vendor } = this
    const base = { id: vendor.id, label: vendor.label, where: vendor.where, local: false, subscription: true, models: [] as string[], defaultModel: '' }
    const binary = findCli(vendor.binary)
    if (binary === undefined) {
      const actions: RuntimeAction[] = vendor.install.url === undefined ? [] : [{ id: 'get', label: `Get ${vendor.label}`, href: vendor.install.url }]
      return { ...base, state: 'unavailable', detail: vendor.install.detail, actions }
    }
    if (this.login !== undefined) {
      const { url, code } = this.prompt
      const host = url === undefined ? undefined : new URL(url).host
      const detail = code !== undefined
        ? `Confirm the code ${code} on ${host ?? 'the sign-in page'}. This card updates once you approve.`
        : `Finish signing in to ${vendor.label} in your browser. This card updates once you are done.`
      const actions: RuntimeAction[] = [
        ...(url === undefined ? [] : [{ id: 'open', label: 'Open the sign-in page', href: url, primary: true }]),
        { id: 'cancel', label: 'Cancel' },
      ]
      return { ...base, state: 'busy', detail, actions }
    }
    if (this.updating) return { ...base, state: 'busy', detail: `Updating ${vendor.label}…`, actions: [] }
    const account = await this.account(binary)
    if (this.disconnected.has(vendor.id)) {
      return {
        ...base,
        state: 'needs-setup',
        detail: `Disconnected. Your agents do not use ${vendor.label} until you reconnect it.${account.signedIn ? ` You are still signed in to ${vendor.label} on this computer.` : ''}`,
        actions: [
          { id: 'reconnect', label: 'Reconnect', primary: true },
          ...(account.signedIn ? [{ id: 'logout', label: `Sign out of ${vendor.label}` }] : []),
        ],
      }
    }
    if (!account.signedIn) {
      return {
        ...base,
        state: 'needs-setup',
        detail: account.fix ?? this.loginError ?? `Sign in to ${vendor.label} to use your plan here. You can also run \`${vendor.binary} ${vendor.loginArgs.join(' ')}\` in a terminal.`,
        actions: account.fix === undefined ? [{ id: 'login', label: 'Sign in', primary: true }, { id: 'check', label: 'Check again' }] : [{ id: 'check', label: 'Check again' }],
      }
    }
    const update = this.outdated !== undefined && vendor.updateArgs !== undefined
    return {
      ...base,
      state: 'ready',
      detail: this.outdated === undefined
        ? `${account.detail} Answers come from your own ${vendor.label}, not this app.`
        : `${account.detail} ${this.outdated}`,
      models: account.models,
      defaultModel: account.defaultModel,
      actions: [
        ...(update ? [{ id: 'update', label: `Update ${vendor.label}`, primary: true }] : []),
        { id: 'disconnect', label: 'Disconnect' },
        { id: 'check', label: 'Check again' },
      ],
    }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'check') {
      this.cached = undefined
      return
    }
    if (actionId === 'disconnect' || actionId === 'reconnect') {
      this.disconnected.set(this.vendor.id, actionId === 'disconnect')
      this.cached = undefined
      return
    }
    if (actionId === 'logout' || actionId === 'update') {
      const binary = findCli(this.vendor.binary)
      const args = actionId === 'logout' ? this.vendor.logoutArgs : this.vendor.updateArgs
      if (binary === undefined || args === undefined) return
      if (actionId === 'update') {
        this.updating = true
        this.onChange()
      }
      try {
        const result = await runCli(binary, args, actionId === 'update' ? 5 * 60_000 : 30_000)
        if (actionId === 'update' && result.code === 0) this.outdated = undefined
        if (actionId === 'update' && result.code !== 0) this.outdated = `Updating did not finish. Run \`${this.vendor.binary} ${args.join(' ')}\` in a terminal.`
      } finally {
        this.updating = false
        if (actionId === 'logout') this.disconnected.set(this.vendor.id, false)
        this.cached = undefined
      }
      return
    }
    if (actionId === 'cancel') {
      // The card goes back at once; a login that ignores the signal must not keep it waiting.
      const child = this.login
      this.login = undefined
      this.prompt = {}
      child?.kill()
      return
    }
    if (actionId !== 'login') throw new Error(`Unknown action "${actionId}".`)
    const binary = findCli(this.vendor.binary)
    if (binary === undefined || this.login !== undefined) return
    this.loginError = undefined
    this.prompt = {}
    // The vendor's own login runs the sign-in; the app shows the page and code it prints, and waits for it to finish.
    const child = spawn(binary, this.vendor.loginArgs, { stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS) })
    this.login = child
    let output = ''
    let opened = false
    const read = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-8000)
      const prompt = readLogin(output, this.vendor.loginHosts)
      if (prompt.url === this.prompt.url && prompt.code === this.prompt.code) return
      this.prompt = prompt
      if (prompt.url !== undefined && !this.vendor.loginOpensBrowser && !opened) {
        opened = true
        this.openUrl?.(prompt.url)
      }
      this.onChange()
    }
    child.stdout?.on('data', read)
    child.stderr?.on('data', read)
    const done = (failed: boolean): void => {
      if (this.login !== child) return
      this.login = undefined
      this.prompt = {}
      this.cached = undefined
      if (failed) this.loginError = `Signing in did not finish. Run \`${this.vendor.binary} ${this.vendor.loginArgs.join(' ')}\` in a terminal, then press Check again.`
      this.onChange()
    }
    child.on('error', () => done(true))
    // `exit`, not `close`: a helper the login started may keep its output open after it ends.
    child.on('exit', code => done(code !== 0))
    this.onChange()
  }

  /** Stop a sign-in that is still waiting, when the plugin unloads. */
  stop(): void {
    this.login?.kill()
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    if (this.disconnected.has(this.vendor.id)) throw new Error(`${this.vendor.label} is disconnected. Reconnect it in Settings, under Models.`)
    const binary = findCli(this.vendor.binary)
    if (binary === undefined) throw new Error(`${this.vendor.label} is not installed. ${this.vendor.install.detail}`)
    const system = request.bot.instructions === '' ? `You are ${request.bot.name}, an agent in PerkOS. Answer the person directly.` : request.bot.instructions
    const { args, stdin } = this.vendor.chat({ system, prompt: promptOf(request), model: request.model, cwd: this.workspace })
    const state: ReadState = { streamed: false }
    try {
      for await (const line of cliLines(binary, args, { cwd: this.workspace, signal: request.signal, ...(stdin === undefined ? {} : { input: stdin }) })) {
        yield* this.vendor.read(line, state)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The vendor refuses an old CLI: the card offers the vendor's update until one runs.
      if (needsUpdate(message) && this.outdated === undefined) {
        this.outdated = message
        this.onChange()
      }
      throw error
    }
  }
}

/**
 * Register one runtime per subscription vendor.
 * @param ctx - plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const workspace = join(config.dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const disconnected = new Disconnected(join(config.dataDir, 'subscriptions.json'))
  for (const vendor of config.vendors ?? VENDORS) {
    const runtime = new SubscriptionRuntime(vendor, workspace, () => {
      void ctx.runtimes.refresh()
    }, config.openUrl, disconnected)
    ctx.effect(() => ctx.runtimes.add(runtime))
    ctx.effect(() => () => runtime.stop())
  }
}
