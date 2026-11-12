/**
 * Who set a step of the work going. It is passed along by whoever knows it and never guessed: a step with nobody
 * known behind it carries none.
 * - `person`: someone at this computer's own window, or holding a paired phone or browser (then with its name).
 * - `computer`: a linked computer asked for it. Who was at that computer is not known here.
 * - `agent`: an agent, in the run of its task.
 * - `reviewer`: the reviewer agent's verdict.
 * - `sparky`: the app coordinating on its own, such as the board that runs on its own.
 */
export type Initiator =
  | { kind: 'person'; device?: string }
  | { kind: 'computer'; nodeId: string }
  | { kind: 'agent'; agentId: string }
  | { kind: 'reviewer' }
  | { kind: 'sparky' }

/**
 * One word for the journal, easy to filter by its start.
 * @param by - who set the step going.
 * @returns `person`, `person:<device>`, `computer:<node id>`, `agent:<agent id>`, `reviewer` or `sparky`.
 */
export function initiatorText(by: Initiator): string {
  if (by.kind === 'person') return by.device === undefined ? 'person' : `person:${by.device}`
  if (by.kind === 'computer') return `computer:${by.nodeId}`
  if (by.kind === 'agent') return `agent:${by.agentId}`
  return by.kind
}
