/**
 * Who set a step of the work going. It is passed along by whoever knows it and never guessed: a step with nobody
 * known behind it carries none.
 * - `person`: someone at this computer's own window, or holding a paired phone or browser (then with its name).
 * - `coordinator`: a paired program running the board without approval rights, under its own name.
 * - `computer`: a linked computer asked for it, with who was behind it there when that computer said so.
 * - `agent`: an agent, in the run of its task.
 * - `reviewer`: the reviewer agent's verdict.
 * - `sparky`: the app coordinating on its own, such as the board that runs on its own.
 */
export type Initiator = Behind | { kind: 'computer'; nodeId: string; for?: Behind }

/** Who is behind a step at the computer where it began. Never a computer: a call does not hop through one to the next. */
export type Behind =
  | { kind: 'person'; device?: string }
  | { kind: 'coordinator'; name: string }
  | { kind: 'agent'; agentId: string }
  | { kind: 'reviewer' }
  | { kind: 'sparky' }

/**
 * What one computer says with each call it makes to a linked one: who is behind the call there, and for a paired
 * phone or browser, what that device may do. The computer that is asked keeps the call under what that someone
 * could do at it: a call never does more for being carried by a computer.
 */
export interface Asking {
  for: Behind
  /** A paired device always carries its scope, including a coordinator without approval rights. */
  scope?: 'view' | 'act' | 'coordinate'
  /** The paired computer let this device create agents. Coordinators may also edit them. */
  agents?: true
}

/** The person at the computer's own window asking. */
export const AT_THE_WINDOW: Asking = { for: { kind: 'person' } }

/** The app itself asking, such as when it keeps two computers in step. */
export const BY_ITSELF: Asking = { for: { kind: 'sparky' } }

/** The longest device name or agent id a statement may carry. */
export const ASKING_NAME = 80

/**
 * A device name or an agent id as a statement carries it: one line of at most `ASKING_NAME` characters. The
 * computer that makes the statement cleans the name with this, so that the one that reads it never refuses a
 * call for the name a person gave their phone.
 * @param name - the name as it is kept here.
 * @returns the name without line breaks or other control characters, cut to length; empty when nothing is left.
 */
export function sayable(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, ASKING_NAME).trim()
}

/**
 * Read a statement that arrived with a call. Every field is checked: it came from another computer.
 * @param value - what arrived.
 * @returns the statement, or undefined when it is not one.
 */
export function askingOf(value: unknown): Asking | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { for: behind, scope, agents } = value as { for?: unknown; scope?: unknown; agents?: unknown }
  if (agents !== undefined && agents !== true) return undefined
  if (typeof behind !== 'object' || behind === null || Array.isArray(behind)) return undefined
  const { kind, device, agentId, name: coordinatorName } = behind as { kind?: unknown; device?: unknown; agentId?: unknown; name?: unknown }
  // A name is one line: it is written in the journal as it is, after the computer and the kind.
  const name = (text: unknown): text is string => typeof text === 'string' && text !== '' && text === sayable(text)
  if (kind === 'coordinator') return name(coordinatorName) && scope === 'coordinate' ? { for: { kind, name: coordinatorName }, scope, ...(agents === true ? { agents } : {}) } : undefined
  if (kind === 'person') {
    if (device === undefined) return scope === undefined && agents === undefined ? { for: { kind } } : undefined
    // A device always says what it may do: one that does not is not taken for one that may act.
    if (!name(device) || (scope !== 'view' && scope !== 'act')) return undefined
    if (agents === true && scope !== 'act') return undefined
    return { for: { kind, device }, scope, ...(agents === true ? { agents } : {}) }
  }
  if (scope !== undefined || agents !== undefined) return undefined
  if (kind === 'agent') return name(agentId) ? { for: { kind, agentId } } : undefined
  if (kind === 'reviewer' || kind === 'sparky') return { for: { kind } }
  return undefined
}

/**
 * One word for the journal, easy to filter by its start.
 * @param by - who set the step going.
 * @returns `person:window`, `person:<device>`, `agent:<agent id>`, `reviewer` or `sparky`; for a linked computer
 * `computer:<node id>`, followed by `/` and who was behind it there when that is known. A device's name is the
 * person's own words and comes last: whatever follows `person:` is the name, a `/` in it included.
 */
export function initiatorText(by: Initiator): string {
  if (by.kind === 'coordinator') return `coordinator:${by.name}`
  if (by.kind === 'person') return by.device === undefined ? 'person:window' : `person:${by.device}`
  if (by.kind === 'computer') return by.for === undefined ? `computer:${by.nodeId}` : `computer:${by.nodeId}/${initiatorText(by.for)}`
  if (by.kind === 'agent') return `agent:${by.agentId}`
  return by.kind
}
