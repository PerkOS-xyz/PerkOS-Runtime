/**
 * Spike: DeepSeek Harness's agent kernel running inside PerkOS Agent.
 *
 * Mounts dsh's loop, sessions, tools, sandbox, approvals, compaction and
 * model layer in a Cordis context of its own, with no dsh launcher, profile
 * or telemetry. Model routes are passed in; keys reach the model layer through
 * environment references that only this process sets.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** A model the engine can use: an OpenAI-compatible endpoint and one model on it. */
export interface EngineRoute {
  /** Route id, lowercase with hyphens, such as `local`. */
  id: string
  label: string
  baseURL: string
  /** Sent as a bearer token; omit for keyless endpoints. */
  apiKey?: string
  model: string
  contextWindow: number
  maxTokens: number
}

export interface EngineOptions {
  /** Where sessions, spilled outputs and engine state live. */
  dataDir: string
  /** The folder the agent works in; writes outside it need approval. */
  workspace: string
  routes: EngineRoute[]
  /** Which route new agents use. */
  defaultRoute: string
  /** Answers an approval request; anything but `allowed-once` refuses. */
  approve?: (request: { tool: string; reason: string }) => Promise<'allowed-once' | 'rejected'>
}

/** The plugins of the kernel, by package, with their configuration. */
function composition(options: EngineOptions): Array<[string, Record<string, unknown>?]> {
  const providers: Record<string, unknown> = {}
  const policies: Array<Record<string, unknown>> = []
  for (const route of options.routes) {
    providers[route.id] = {
      displayName: route.label,
      api: 'openai-completions',
      baseURL: route.baseURL,
      // pi-ai sends a key on every request; keyless endpoints get a placeholder.
      apiKeyEnv: envOf(route),
      models: [{ id: route.model, name: route.model, contextWindow: route.contextWindow, maxTokens: route.maxTokens }],
    }
    // Small windows need headroom that fits them, or compaction refuses the model.
    if (route.contextWindow <= 131072) {
      policies.push({ provider: route.id, model: route.model, headroomTokens: Math.floor(route.contextWindow / 8) })
    }
  }
  const home = join(options.dataDir, 'engine')
  const defaultRoute = options.routes.find(route => route.id === options.defaultRoute)
  if (defaultRoute === undefined) throw new Error(`No route "${options.defaultRoute}".`)
  return [
    ['@deepseek-ai/dsh-llm'],
    ['@deepseek-ai/dsh-llm-pi-ai', { providers }],
    ['@deepseek-ai/dsh-llm-retry'],
    ['@deepseek-ai/dsh-session'],
    ['@deepseek-ai/dsh-session-persistence-jsonl', { root: join(home, 'sessions'), compression: 'none' }],
    ['@deepseek-ai/dsh-session-projection'],
    ['@deepseek-ai/dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
    ['@deepseek-ai/dsh-session-checkpoint-policy'],
    ['@deepseek-ai/dsh-agent'],
    ['@deepseek-ai/dsh-agent-default-model', { provider: defaultRoute.id, model: defaultRoute.model }],
    ['@deepseek-ai/dsh-system-prompt', { personaPrefix: 'You are a coding agent in PerkOS Agent, working in the person\'s folder.' }],
    ['@deepseek-ai/dsh-tools'],
    ['@deepseek-ai/dsh-tool-executor-native'],
    ['@deepseek-ai/dsh-working-directory'],
    ['@deepseek-ai/dsh-subprocess-local'],
    ['@deepseek-ai/dsh-sandbox-local'],
    ['@deepseek-ai/dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: options.workspace }],
    ['@deepseek-ai/dsh-fs-sandbox', { cwd: options.workspace }],
    ['@deepseek-ai/dsh-bash-sandbox', { timeoutMs: 60000 }],
    ['@deepseek-ai/dsh-user-approval', { policy: 'ask' }],
    ['@deepseek-ai/dsh-permission-presets', { presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    } }],
    ['@deepseek-ai/dsh-shell-env'],
    ['@deepseek-ai/dsh-tool-bash'],
    ['@deepseek-ai/dsh-tool-fs', { applyPatch: false }],
    ['@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }],
    ['@deepseek-ai/dsh-agent-instructions', { maxBytes: 65536 }],
    ['@deepseek-ai/dsh-token-meter'],
    ['@deepseek-ai/dsh-compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }],
    ['@deepseek-ai/dsh-compaction-basic', { modelPolicies: policies }],
    ['@deepseek-ai/dsh-spill-local', { root: join(home, 'spill') }],
    ['@deepseek-ai/dsh-spill-policy', { maxInlineTokens: 12500 }],
    ['@deepseek-ai/dsh-tool-call-timeout-policy'],
    ['@deepseek-ai/dsh-repeat-tool-reminder', { thresholds: [3, 5, 8], argumentsPreviewChars: 500 }],
    ['@deepseek-ai/dsh-agent-loop', { agents: [] }],
  ]
}

function envOf(route: EngineRoute): string {
  return `PERKOS_ENGINE_KEY_${route.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

/** A running kernel. */
export interface Engine {
  ctx: Context
  /** Start a new agent session in the workspace. */
  create(): Promise<Agent>
  /** Reopen a stored session. */
  resume(sessionId: string): Promise<Agent>
  /** Send a message and wait until the agent and its children are idle. */
  run(agent: Agent, text: string): Promise<void>
  dispose(): Promise<void>
}

/**
 * Mount the kernel.
 * @param options - data folder, workspace, model routes and the approval answerer.
 * @returns the running engine.
 */
export async function startEngine(options: EngineOptions): Promise<Engine> {
  const home = join(options.dataDir, 'engine')
  mkdirSync(home, { recursive: true })
  // Anything dsh defaults to its home folder stays inside ours.
  process.env['DSH_HOME'] = home
  process.env['DSH_TELEMETRY_DISABLED'] = '1'
  for (const route of options.routes) process.env[envOf(route)] = route.apiKey ?? 'keyless'

  const ctx = new Context()
  const fibers: Array<{ name: string; ready: PromiseLike<unknown> }> = []
  for (const [name, config] of composition(options)) {
    const module = await import(name) as { default?: unknown }
    const plugin = (module.default ?? module) as Parameters<Context['plugin']>[0]
    fibers.push({ name, ready: ctx.plugin(plugin, config ?? {}) })
  }
  const pending = new Set(fibers.map(fiber => fiber.name))
  const all = Promise.all(fibers.map(async fiber => {
    await fiber.ready
    pending.delete(fiber.name)
  }))
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Engine did not start; waiting on: ${[...pending].join(', ')}`)), 20000).unref())
  await Promise.race([all, timeout])

  ctx.on('approval/request', async function (req) {
    const answer = options.approve === undefined ? 'rejected' : await options.approve({ tool: req.toolName, reason: req.reason ?? '' })
    return answer
  })

  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  if (agents === undefined || sessions === undefined) throw new Error('Engine started without agents or sessions.')
  const defaultModel = ctx.get('agentDefaultModel')
  const agentOptions = (): AgentOptions => ({ ...defaultModel?.currentSelection() })
  const setup = (agentCtx: Context): void => {
    installModelSelection(agentCtx)
  }

  return {
    ctx,
    create: async () => {
      const sessionId = `session-${randomUUID()}` as SessionId
      const { agent } = await agents.create({ sessionId, meta: { cwd: options.workspace }, agentOptions: agentOptions(), setup })
      await agent.whenIdle()
      return agent
    },
    resume: async (sessionId: string) => {
      const { agent } = await agents.resume({ resumeSessionId: sessionId as SessionId, agentOptions: agentOptions(), setup })
      await agent.whenIdle()
      return agent
    },
    run: async (agent, text) => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      await sessions.flush(agent.session)
    },
    dispose: async () => {
      await ctx.fiber.dispose()
    },
  }
}
