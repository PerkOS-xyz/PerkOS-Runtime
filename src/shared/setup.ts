/**
 * The first-run check: the app opens on the setup wizard until some model can
 * answer, and the wizard points Sparky at the first model that can.
 */
import { SPARKY_AVATAR } from './avatars'
import type { Bot, RuntimeAction, RuntimeStatus } from './contract'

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

/** The runtimes that answer for one another on this computer: when one cannot, the other does. */
const LOCAL = ['builtin', 'ollama']

/**
 * @param sparky - Sparky.
 * @param runtimes - every runtime's status.
 * @returns whether a message to Sparky would be answered now: by his own runtime, or by the other local one in its place.
 */
export function canAnswer(sparky: Bot, runtimes: readonly RuntimeStatus[]): boolean {
  const ready = (id: string): boolean => runtimes.find(runtime => runtime.id === id)?.state === 'ready'
  return ready(sparky.runtime) || (LOCAL.includes(sparky.runtime) && LOCAL.some(ready))
}

/** Below this much memory a model on the computer is not what Sparky recommends first. */
export const ROOMY_MEMORY_GB = 16

/** A model this computer can download and run. */
export interface LocalChoice {
  /** The action that downloads it, for `runtimes.act` on the built-in runtime. */
  action: string
  label: string
  sizeGb: number
  /** Its download was started and stopped before the end, with why when the app knows: pressing again goes on from there. */
  stopped?: { why?: string }
}

/**
 * What Sparky says about how he will think, the first time and whenever setup is opened: one thing to do, not a
 * list. The list of every way stays one press away.
 */
export type ModelAdvice =
  /** Something can answer already. */
  | { kind: 'ready'; runtime: RuntimeStatus }
  /** A model is on its way to this computer. */
  | { kind: 'getting'; label: string; percent?: number }
  /** A subscription's program is installed and signed in: one press connects it. The others found the same way follow. */
  | { kind: 'connect'; runtime: RuntimeStatus; action: RuntimeAction; others: RuntimeStatus[] }
  /**
   * Nothing to connect: a model on this computer, a free one online, or both.
   * `local` is left out when this computer cannot run one, with `why` when the app knows why.
   * `small` is true when the computer has little memory: the model on it is then not the first thing offered.
   */
  | { kind: 'choose'; local?: LocalChoice; small: boolean; memoryGb?: number; why?: string }
  /** Nothing is here and the internet cannot be reached. */
  | { kind: 'offline' }

/** The subscriptions Sparky names first, in order. */
const SUBSCRIPTIONS = ['claude-code', 'codex', 'grok']

/**
 * @param runtimes - every runtime's status.
 * @param online - whether the computer says it reaches a network.
 * @returns what Sparky recommends about the model he thinks with.
 */
export function modelAdvice(runtimes: readonly RuntimeStatus[], online: boolean): ModelAdvice {
  const rank = (id: string): number => {
    const index = SPARKY_PREFERENCE.indexOf(id)
    return index < 0 ? SPARKY_PREFERENCE.length : index
  }
  const ready = runtimes.filter(runtime => runtime.state === 'ready').sort((a, b) => rank(a.id) - rank(b.id))[0]
  if (ready !== undefined) return { kind: 'ready', runtime: ready }

  const builtin = runtimes.find(runtime => runtime.builtin !== undefined)
  const coming = builtin?.builtin?.models.find(model => model.download?.state === 'running')
  if (coming !== undefined) return { kind: 'getting', label: coming.label, ...(coming.download?.percent === undefined ? {} : { percent: coming.download.percent }) }

  // Signed in already: connecting is one press, and nothing is downloaded.
  const signedIn = SUBSCRIPTIONS
    .map(id => runtimes.find(runtime => runtime.id === id))
    .filter((runtime): runtime is RuntimeStatus => runtime?.cli?.installed === true && runtime.cli.signedIn && !runtime.cli.connected)
    .flatMap(runtime => {
      const action = runtime.actions.find(each => each.id === 'connect')
      return action === undefined ? [] : [{ runtime, action }]
    })
  const first = signedIn[0]
  if (first !== undefined) return { kind: 'connect', ...first, others: signedIn.slice(1).map(each => each.runtime) }

  const view = builtin?.builtin
  // The smallest one the computer can run: the first answer comes soonest, and a stronger one can follow later.
  const smallest = view?.models.filter(model => model.unavailable === undefined && model.fitsMemory && model.fitsDisk).sort((a, b) => a.sizeGb - b.sizeGb)[0]
  const halted = smallest?.download !== undefined && smallest.download.state !== 'running' ? { stopped: smallest.download.failure === undefined ? {} : { why: smallest.download.failure } } : {}
  const local = smallest === undefined || builtin?.state === 'unavailable' ? undefined : { action: `install:${smallest.id}`, label: smallest.label, sizeGb: smallest.sizeGb, ...halted }
  // With nothing on this computer and no network, neither way can start.
  if (!online) return { kind: 'offline' }
  const memoryGb = view?.computer.memoryGb
  return {
    kind: 'choose',
    ...(local === undefined ? {} : { local }),
    small: memoryGb !== undefined && memoryGb < ROOMY_MEMORY_GB,
    ...(memoryGb === undefined ? {} : { memoryGb }),
    ...(local !== undefined ? {} : view?.computer.blocked !== undefined ? { why: view.computer.blocked } : builtin !== undefined && builtin.detail !== '' ? { why: builtin.detail } : {}),
  }
}
