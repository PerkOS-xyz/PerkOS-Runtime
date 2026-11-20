/**
 * The first-run check: the app opens on the setup wizard until some model can
 * answer, and the wizard points Sparky at the first model that can.
 */
import { SPARKY_AVATAR } from './avatars'
import type { AccessMode, Bot, Project, RosterNode, RuntimeAction, RuntimeStatus } from './contract'

/** The runtimes Sparky prefers: this computer first, then the person's own subscriptions, then free models online. */
const SPARKY_PREFERENCE = ['builtin', 'ollama', 'claude-code', 'codex', 'grok', 'free']

/**
 * @param runtimes - every runtime's status.
 * @returns whether some model can answer now.
 */
export function hasModel(runtimes: readonly RuntimeStatus[]): boolean {
  return runtimes.some(answers)
}

/**
 * The one rule for whether a runtime answers a message now: it is ready, or it is busy with something else while
 * a model of its own is still there (the built-in runtime keeps answering with the model it has while another
 * downloads). The core uses this same rule to pick what answers.
 */
export function answers(status: RuntimeStatus | undefined): boolean {
  return status !== undefined && (status.state === 'ready' || (status.state !== 'unavailable' && status.models.length > 0))
}

/**
 * @param bots - the person's agents.
 * @returns Sparky: the agent with Sparky's face, or else the one named Sparky.
 */
export function sparkyOf<T extends Pick<Bot, 'avatar' | 'name'>>(bots: readonly T[]): T | undefined {
  return bots.find(bot => bot.avatar === SPARKY_AVATAR) ?? bots.find(bot => bot.name === 'Sparky')
}

type BuildAgent = { name?: string; role?: string | undefined; runtime?: string | undefined }

export function buildPreference(agent: BuildAgent): number {
  if (/\breviewer\b/i.test(agent.name ?? '')) return 2
  return agent.role?.trim().toLowerCase() === 'builder' ? 0 : 1
}

export function buildCandidates<T extends BuildAgent>(agents: readonly T[], pressure?: boolean): T[] {
  return agents.filter(agent => agent.role?.trim().toLowerCase() !== 'reviewer'
    && !(pressure === true && agent.runtime !== undefined && isLocal(agent.runtime)))
    .sort((a, b) => buildPreference(a) - buildPreference(b))
}

export const NO_BUILDER = 'No agent on this computer can build it: add a builder here or choose another computer.'
export const NO_ACCESS_BUILDER = 'No builder on this computer supports the project’s access level.'
export const NO_ACCESS_REVIEWER = 'No reachable reviewer supports the project’s access level.'

/** Older peers only announce a runtime id. Grok has always required Full access for board work. */
export function runtimeAccess(runtime?: string, levels?: readonly AccessMode[]): readonly AccessMode[] {
  return levels ?? (runtime === 'grok' ? ['full'] : ['ask', 'full'])
}

/** A peer must be able to take the task under both computers’ settings. */
export function supportsRemoteAccess(
  project: Pick<Project, 'id' | 'access'>,
  node: Pick<RosterNode, 'fullAccessProjects'> | undefined,
  runtime?: string,
  levels?: readonly AccessMode[],
): boolean {
  const supported = runtimeAccess(runtime, levels)
  return supported.includes(project.access ?? 'ask') && supported.includes(node?.fullAccessProjects?.includes(project.id) ? 'full' : 'ask')
}

export function buildersFor<T extends Pick<Bot, 'avatar' | 'name' | 'orgId' | 'role'>>(
  bots: readonly T[], orgId: string,
): { sparky: T | undefined; candidates: T[] } {
  const eligible = bots.filter(bot => bot.orgId === undefined || bot.orgId === orgId)
  const sparky = sparkyOf(eligible)
  return { sparky, candidates: eligible.filter(bot => bot !== sparky && bot.role.trim().toLowerCase() !== 'reviewer') }
}

/**
 * @param sparky - Sparky.
 * @param runtimes - every runtime's status.
 * @returns the runtime Sparky should move to, or undefined while its own can answer or nothing else can.
 */
export function runtimeForSparky(sparky: Bot, runtimes: readonly RuntimeStatus[]): string | undefined {
  const own = runtimes.find(runtime => runtime.id === sparky.runtime)
  // His own answers. Or it is a subscription that is busy, such as one resting on its plan's limit: it comes back
  // by itself, and the person chose it.
  if (answers(own) || (own?.state === 'busy' && own.subscription === true)) return undefined
  const rank = (id: string): number => {
    const index = SPARKY_PREFERENCE.indexOf(id)
    return index < 0 ? SPARKY_PREFERENCE.length : index
  }
  // Where he moves is what the advice calls ready: the same rule, so the two never disagree.
  return runtimes.filter(answers).sort((a, b) => rank(a.id) - rank(b.id))[0]?.id
}

/** The runtimes that answer for one another on this computer: when one cannot, the other does. */
const LOCAL = ['builtin', 'ollama']

/** @returns whether a runtime is one that runs on this computer. */
export function isLocal(runtimeId: string): boolean {
  return LOCAL.includes(runtimeId)
}

/**
 * @param sparky - Sparky.
 * @param runtimes - every runtime's status.
 * @returns whether a message to Sparky would be answered now: by his own runtime, or by the other local one in its place.
 */
export function canAnswer(sparky: Bot, runtimes: readonly RuntimeStatus[]): boolean {
  if (answers(runtimes.find(runtime => runtime.id === sparky.runtime))) return true
  // The other local runtime stands in only when it is ready, with a model to use: the core's own condition.
  return isLocal(sparky.runtime) && runtimes.some(runtime => runtime.id !== sparky.runtime && isLocal(runtime.id) && runtime.state === 'ready' && runtime.defaultModel !== '')
}

/** Below this much memory a model on the computer is not what Sparky recommends first. */
export const ROOMY_MEMORY_GB = 16

/** A model this computer can download and run. */
export interface LocalChoice {
  /** The action that downloads it, for `runtimes.act` on the built-in runtime. */
  action: string
  label: string
  sizeGb: number
  /** The whole file is on this computer already: what is still to download is what runs it. */
  here?: true
  /**
   * Its download was started and stopped before the end, with why when the app knows. `kept` says part of the
   * file is still here, so pressing again goes on from there.
   */
  stopped?: { why?: string; kept: boolean }
}

/**
 * What Sparky says about how he will think, the first time and whenever setup is opened: one thing to do, not a
 * list. The list of every way stays one press away.
 */
export type ModelAdvice =
  /** Something can answer already. */
  | { kind: 'ready'; runtime: RuntimeStatus }
  /** Sparky's own subscription is busy, such as resting on its plan's limit: it says when it is back. */
  | { kind: 'waiting'; runtime: RuntimeStatus }
  /** A model is on its way to this computer. `percent` is how much of its file is here. */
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
 * @param sparky - Sparky, when there is one: what he recommends starts from what he thinks with.
 * @returns what Sparky recommends about the model he thinks with.
 */
export function modelAdvice(runtimes: readonly RuntimeStatus[], online: boolean, sparky?: Bot): ModelAdvice {
  const rank = (id: string): number => {
    const index = SPARKY_PREFERENCE.indexOf(id)
    return index < 0 ? SPARKY_PREFERENCE.length : index
  }
  const own = sparky === undefined ? undefined : runtimes.find(runtime => runtime.id === sparky.runtime)
  // What he thinks with comes first: when it answers, that is what he names, not a higher-ranked one he does not use.
  if (answers(own) && own !== undefined) return { kind: 'ready', runtime: own }
  // His subscription is busy and comes back by itself: he does not offer something else in its place.
  if (own?.state === 'busy' && own.subscription === true) return { kind: 'waiting', runtime: own }
  const ready = runtimes.filter(answers).sort((a, b) => rank(a.id) - rank(b.id))[0]
  if (ready !== undefined) return { kind: 'ready', runtime: ready }

  const builtin = runtimes.find(runtime => runtime.builtin !== undefined)
  const coming = builtin?.builtin?.models.find(model => model.download?.state === 'running')
  // How much of the model's own file is here: the runtime's percent is of whichever file it is fetching, the engine first.
  if (coming !== undefined) {
    // No share is given when the model's file is here already and what downloads is what runs it.
    const share = coming.onDisk ? Number.NaN : Math.floor((coming.haveGb / coming.sizeGb) * 100)
    return { kind: 'getting', label: coming.label, ...(Number.isFinite(share) ? { percent: Math.max(0, Math.min(99, share)) } : {}) }
  }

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
  const fitting = view?.models.filter(model => model.unavailable === undefined && model.fitsMemory && model.fitsDisk) ?? []
  // One that is here already needs no model download. Else the smallest: the first answer comes soonest, and a
  // stronger one can follow later.
  const pick = fitting.filter(model => model.onDisk).sort((a, b) => a.sizeGb - b.sizeGb)[0] ?? [...fitting].sort((a, b) => a.sizeGb - b.sizeGb)[0]
  const halted = pick?.download !== undefined && pick.download.state !== 'running'
    ? { stopped: { ...(pick.download.failure === undefined ? {} : { why: pick.download.failure }), kept: pick.haveGb > 0 } }
    : {}
  const local: LocalChoice | undefined = pick === undefined || builtin?.state === 'unavailable'
    ? undefined
    : { action: `install:${pick.id}`, label: pick.label, sizeGb: pick.sizeGb, ...(pick.onDisk ? { here: true as const } : {}), ...halted }
  // With nothing on this computer and no network, neither way can start.
  if (!online) return { kind: 'offline' }
  const memoryGb = view?.computer.memoryGb
  return {
    kind: 'choose',
    ...(local === undefined ? {} : { local }),
    // As the person knows their computer: a "16 GB" one reports a little less on some systems.
    small: memoryGb !== undefined && Math.round(memoryGb) < ROOMY_MEMORY_GB,
    ...(memoryGb === undefined ? {} : { memoryGb }),
    ...(local !== undefined ? {} : view?.computer.blocked !== undefined ? { why: view.computer.blocked } : builtin !== undefined && builtin.detail !== '' ? { why: builtin.detail } : {}),
  }
}

/**
 * What Home says while nothing answers for Sparky, or undefined when a message to him would be answered.
 * @returns `waiting` with the name of his subscription when it is busy; `getting` while a model for this computer
 *   downloads and he thinks with one on this computer; else nothing more than that he lacks one.
 */
export function lacking(sparky: Bot, runtimes: readonly RuntimeStatus[]): { waiting?: string; getting?: { label: string; percent?: number } } | undefined {
  if (runtimes.length === 0 || canAnswer(sparky, runtimes)) return undefined
  const advice = modelAdvice(runtimes, true, sparky)
  if (advice.kind === 'waiting') return { waiting: advice.runtime.label }
  // Only a model for this computer makes him answer by itself, and only when that is what he thinks with.
  if (advice.kind === 'getting' && isLocal(sparky.runtime)) return { getting: { label: advice.label, ...(advice.percent === undefined ? {} : { percent: advice.percent }) } }
  return {}
}
