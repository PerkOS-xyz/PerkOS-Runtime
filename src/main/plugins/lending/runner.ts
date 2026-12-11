import type { Context } from '@deepseek-ai/cordis'
import type { LendingTaskRef } from '../../../shared/contract'
import { field } from '../../core/json'
import type { EngineRoute } from '../../core/runtime'
import { LendingRouteUnavailable, type LendingDesk } from './desk'

type DeskWork = Parameters<LendingDesk['run']>[3]
type SeatContext = Parameters<DeskWork>[1]

export type LendingExecutionProfile = Readonly<Pick<SeatContext, 'runtime' | 'model' | 'routeClass'>>

export type LendingExecutor<T> = (input: {
  profile: LendingExecutionProfile
  prompt: SeatContext['prompt']
  memory: SeatContext['memory']
  task: Parameters<DeskWork>[2]
  budget: Parameters<DeskWork>[3]
  signal: AbortSignal
  run(argv: string[]): Promise<string>
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
}) => Promise<T>

export type LendingExecutorResolver<T> = (profile: LendingExecutionProfile) => LendingExecutor<T> | Promise<LendingExecutor<T>>

export class LendingRunner<T> {
  private readonly resolve: LendingExecutorResolver<T>

  constructor(desk: LendingDesk, resolve: LendingExecutorResolver<T>)
  constructor(desk: LendingDesk, profile: LendingExecutionProfile, execute: LendingExecutor<T>)
  constructor(private readonly desk: LendingDesk, profile: LendingExecutionProfile | LendingExecutorResolver<T>, execute?: LendingExecutor<T>) {
    this.resolve = typeof profile === 'function' ? profile : current => {
      if (current.runtime !== profile.runtime || current.model !== profile.model || current.routeClass !== profile.routeClass) {
        throw new LendingRouteUnavailable('The lending runner profile does not match the grant’s approved model route.')
      }
      return execute!
    }
  }

  run(ref: LendingTaskRef, issuer: string, checkout: string | undefined,
    bundle?: NonNullable<Parameters<LendingDesk['run']>[4]>['bundle']): Promise<T> {
    let execute: LendingExecutor<T>
    return this.desk.run(ref, issuer, checkout, (guest, { runtime, model, routeClass, prompt, memory }, task, budget) => {
      const run: typeof guest.run = (argv, input) => {
        guest.signal.throwIfAborted()
        return input === undefined ? guest.run(argv) : guest.run(argv, input)
      }
      guest.signal.throwIfAborted()
      return execute({
        profile: { runtime, model, routeClass }, prompt, memory, task, budget, signal: guest.signal,
        run,
        readFile: path => run(['/usr/local/bin/node', '-e',
          "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", '--', path]),
        writeFile: async (path, content) => {
          await run(['/usr/local/bin/node', '-e',
            "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], fs.readFileSync(0))", '--', path], content)
        },
      })
    }, {
      bundle,
      prepare: ({ runtime, model, routeClass }) => {
        const resolved = this.resolve({ runtime, model, routeClass })
        if (typeof resolved === 'function') execute = resolved
        else return resolved.then(result => { execute = result })
      },
    })
  }
}

/** The built-in inference server stays on the host. Tool requests only reach the guest. */
export function builtinLendingExecutor(ctx: Context): LendingExecutorResolver<void> {
  return async ({ runtime, model, routeClass }) => {
    if (runtime !== 'builtin' || model === '' || routeClass !== 'local') throw new LendingRouteUnavailable()
    const builtin = ctx.get('runtimes')?.get(runtime)
    if (builtin?.route === undefined || builtin.chatOnly) throw new LendingRouteUnavailable()
    const route = await builtin.route(model)
    const endpoint = new URL(route.baseURL)
    if (route.id !== runtime || route.model !== model || route.routeClass !== routeClass
      || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') throw new LendingRouteUnavailable()
    return input => runBuiltin(route, input)
  }
}

const actionSchema = {
  type: 'object', required: ['action'], additionalProperties: false,
  properties: {
    action: { enum: ['run', 'read', 'write', 'done'] },
    argv: { type: 'array', items: { type: 'string' } },
    path: { type: 'string' }, content: { type: 'string' },
  },
}

async function runBuiltin(route: EngineRoute, { prompt, memory, task, budget, signal, run, readFile, writeFile }:
  Parameters<LendingExecutor<void>>[0]): Promise<void> {
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const response = await fetch(new URL(path, route.baseURL), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify(body), signal, redirect: 'error',
    })
    if (!response.ok) throw new Error(`The built-in lending model could not answer (HTTP ${response.status}).`)
    return response.json()
  }
  const messages = [
    { role: 'system', content: [prompt, memory,
      'Work in the guest checkout. Reply with one JSON action each turn. Use {"action":"run","argv":["command","arg"]}, '
      + '{"action":"read","path":"file"}, {"action":"write","path":"file","content":"text"}, '
      + 'or {"action":"done"} when the changes and checks are complete.',
    ].filter(Boolean).join('\n\n') },
    { role: 'user', content: JSON.stringify(task) },
  ]
  for (;;) {
    signal.throwIfAborted()
    const formatted = field(await post('/apply-template', { messages, chat_template_kwargs: { enable_thinking: false } }), 'prompt')
    if (typeof formatted !== 'string') throw new Error('The built-in lending model could not format its prompt.')
    const tokens = field(await post('/tokenize', { content: formatted, add_special: true }), 'tokens')
    if (!Array.isArray(tokens) || tokens.length === 0 || !tokens.every(Number.isSafeInteger)) {
      throw new Error('The built-in lending model could not count its prompt tokens.')
    }
    // llama.cpp can finish a partial UTF-8 character after n_predict.
    const max = Math.min(route.maxTokens, budget.remaining() - tokens.length, route.contextWindow - tokens.length) - 3
    if (max < 1) throw new Error('The lending prompt leaves no room in the token budget or model context.')
    signal.throwIfAborted()
    const finishGeneration = budget.beginGeneration()
    let spent = tokens.length + max + 3
    let reported = false
    let answer: unknown
    try {
      answer = await post('/completion', { prompt: tokens, n_predict: max, json_schema: actionSchema, stream: false })
      const predicted = field(answer, 'tokens_predicted')
      if (typeof predicted !== 'number' || !Number.isSafeInteger(predicted) || predicted < 1 || predicted > max + 3) {
        throw new Error('The built-in lending model returned invalid token usage.')
      }
      spent = tokens.length + predicted
      reported = field(answer, 'model') === route.model && field(answer, 'truncated') !== true
    } finally { finishGeneration(spent, reported) }
    signal.throwIfAborted()
    const content = field(answer, 'content')
    if (field(answer, 'model') !== route.model || field(answer, 'truncated') === true || typeof content !== 'string') {
      throw new Error('The built-in lending model returned an invalid completion.')
    }
    const action: unknown = JSON.parse(content)
    const kind = field(action, 'action')
    if (kind === 'done') return
    const argv = field(action, 'argv')
    const path = field(action, 'path')
    const replacement = field(action, 'content')
    let output = ''
    try {
      if (kind === 'run' && Array.isArray(argv) && argv.length > 0 && argv.every(arg => typeof arg === 'string')) output = await run(argv)
      else if (kind === 'read' && typeof path === 'string') output = await readFile(path)
      else if (kind === 'write' && typeof path === 'string' && typeof replacement === 'string') await writeFile(path, replacement)
      else throw new Error('Invalid guest tool action.')
    } catch (error) {
      signal.throwIfAborted()
      output = String(error instanceof Error ? error.message : error)
    }
    messages.push({ role: 'assistant', content }, { role: 'user', content: JSON.stringify({ toolOutput: output.slice(0, 8192) }) })
  }
}
