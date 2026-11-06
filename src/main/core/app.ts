/**
 * Builds the core: one Cordis context with the core services, then the
 * built-in plugins in a fixed order. Person-installed plugins and settings
 * will load after the built-ins so they win.
 */
import { Context } from '@deepseek-ai/cordis'
import * as runtimeOllama from '../plugins/runtime-ollama'
import { Bots } from './bots'
import { Chats } from './chats'
import { Runtimes } from './runtimes'

export interface CoreOptions {
  /** Folder for bots, chats and settings. */
  dataDir: string
}

/** Built-in plugins, loaded in this order. */
const BUILT_IN = [runtimeOllama]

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
  for (const plugin of BUILT_IN) await ctx.plugin(plugin)
  return ctx
}
