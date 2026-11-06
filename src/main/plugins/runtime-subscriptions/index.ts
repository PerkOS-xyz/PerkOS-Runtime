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
import { cliLines, findCli } from '../../core/cli'
import type { BotRuntime, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { type Account, type ReadState, type Vendor, VENDORS } from './vendors'

export const name = 'runtime-subscriptions'
export const inject = ['runtimes']

export interface Config {
  /** The app's data folder; the CLIs run in an empty `<dataDir>/workspace`, away from the person's files. */
  dataDir: string
  /** The vendors to offer; all of them when absent. */
  vendors?: readonly Vendor[]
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

class SubscriptionRuntime implements BotRuntime {
  readonly id: string
  private cached: { at: number; account: Account } | undefined
  private login: ChildProcess | undefined
  private loginError: string | undefined

  constructor(private readonly vendor: Vendor, private readonly workspace: string, private readonly onChange: () => void) {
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
      return { ...base, state: 'busy', detail: `Finish signing in to ${vendor.label} in your browser, then come back here.`, actions: [{ id: 'cancel', label: 'Cancel' }] }
    }
    const account = await this.account(binary)
    if (!account.signedIn) {
      return {
        ...base,
        state: 'needs-setup',
        detail: account.fix ?? this.loginError ?? `Sign in to ${vendor.label} to use your plan here. You can also run \`${vendor.binary} ${vendor.loginArgs.join(' ')}\` in a terminal.`,
        actions: account.fix === undefined ? [{ id: 'login', label: 'Sign in', primary: true }, { id: 'check', label: 'Check again' }] : [{ id: 'check', label: 'Check again' }],
      }
    }
    return {
      ...base,
      state: 'ready',
      detail: `${account.detail} Answers come from your own ${vendor.label}, not this app.`,
      models: account.models,
      defaultModel: account.defaultModel,
      actions: [{ id: 'check', label: 'Check again' }],
    }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'check') {
      this.cached = undefined
      return
    }
    if (actionId === 'cancel') {
      this.login?.kill()
      return
    }
    if (actionId !== 'login') throw new Error(`Unknown action "${actionId}".`)
    const binary = findCli(this.vendor.binary)
    if (binary === undefined || this.login !== undefined) return
    this.loginError = undefined
    // The vendor's own login opens the browser; the app only waits for it to finish.
    const child = spawn(binary, this.vendor.loginArgs, { stdio: 'ignore', signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS) })
    this.login = child
    const done = (failed: boolean): void => {
      if (this.login !== child) return
      this.login = undefined
      this.cached = undefined
      if (failed) this.loginError = `Signing in did not finish. Run \`${this.vendor.binary} ${this.vendor.loginArgs.join(' ')}\` in a terminal, then press Check again.`
      this.onChange()
    }
    child.on('error', () => done(true))
    child.on('close', code => done(code !== 0))
    this.onChange()
  }

  /** Stop a sign-in that is still waiting, when the plugin unloads. */
  stop(): void {
    this.login?.kill()
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    const binary = findCli(this.vendor.binary)
    if (binary === undefined) throw new Error(`${this.vendor.label} is not installed. ${this.vendor.install.detail}`)
    const system = request.bot.instructions === '' ? `You are ${request.bot.name}, an agent in PerkOS. Answer the person directly.` : request.bot.instructions
    const { args, stdin } = this.vendor.chat({ system, prompt: promptOf(request), model: request.model, cwd: this.workspace })
    const state: ReadState = { streamed: false }
    for await (const line of cliLines(binary, args, { cwd: this.workspace, signal: request.signal, ...(stdin === undefined ? {} : { input: stdin }) })) {
      yield* this.vendor.read(line, state)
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
  for (const vendor of config.vendors ?? VENDORS) {
    const runtime = new SubscriptionRuntime(vendor, workspace, () => {
      void ctx.runtimes.refresh()
    })
    ctx.effect(() => ctx.runtimes.add(runtime))
    ctx.effect(() => () => runtime.stop())
  }
}
