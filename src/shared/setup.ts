/**
 * The first-run check: the app opens on the setup wizard until some model can
 * answer, and the wizard points Sparky at the first model that can.
 */
import { SPARKY_AVATAR } from './avatars'
import type { Bot, RuntimeStatus } from './contract'

/** The runtimes Sparky prefers: this computer first, then the person's own subscriptions, then free models online. */
const SPARKY_PREFERENCE = ['builtin', 'ollama', 'claude-code', 'codex', 'grok', 'free']

/**
 * @param runtimes - every runtime's status.
 * @returns whether some model can answer now.
 */
export function hasModel(runtimes: readonly RuntimeStatus[]): boolean {
  return runtimes.some(runtime => runtime.state === 'ready')
}

/**
 * @param bots - the person's agents.
 * @returns Sparky: the agent with Sparky's face, or else the one named Sparky.
 */
export function sparkyOf(bots: readonly Bot[]): Bot | undefined {
  return bots.find(bot => bot.avatar === SPARKY_AVATAR) ?? bots.find(bot => bot.name === 'Sparky')
}

/**
 * @param sparky - Sparky.
 * @param runtimes - every runtime's status.
 * @returns the runtime Sparky should move to, or undefined while its own can answer or nothing else can.
 */
export function runtimeForSparky(sparky: Bot, runtimes: readonly RuntimeStatus[]): string | undefined {
  if (runtimes.find(runtime => runtime.id === sparky.runtime)?.state === 'ready') return undefined
  const rank = (id: string): number => {
    const index = SPARKY_PREFERENCE.indexOf(id)
    return index < 0 ? SPARKY_PREFERENCE.length : index
  }
  return runtimes.filter(runtime => runtime.state === 'ready').sort((a, b) => rank(a.id) - rank(b.id))[0]?.id
}
