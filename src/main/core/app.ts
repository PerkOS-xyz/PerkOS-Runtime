/**
 * Builds the core: one Cordis context with the core services, then the
 * built-in plugins in a fixed order. Person-installed plugins and settings
 * will load after the built-ins so they win.
 */
import { Context } from '@deepseek-ai/cordis'
import * as runtimeBuiltin from '../plugins/runtime-builtin'
import * as runtimeOllama from '../plugins/runtime-ollama'
import { Bots } from './bots'
import { Chats } from './chats'
import { Runtimes } from './runtimes'

export interface CoreOptions {
  /** Folder for bots, chats and settings. */
  dataDir: string
}

/**
 * Start the core.
 * @param options - where data lives.
 * @returns the root context. Dispose `ctx.fiber` to shut down.
 */
export async function startCore(options: CoreOptions): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Bots, { dataDir: options.dataDir })
  await ctx.plugin(Chats, { dataDir: options.dataDir })
  // Built-in plugins, in this order: the built-in model first, so it heads "This computer".
  await ctx.plugin(runtimeBuiltin, { dataDir: options.dataDir })
  await ctx.plugin(runtimeOllama)
  return ctx
}
