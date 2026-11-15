/**
 * The name a person gives this computer in the app. Other computers, paired phones and the PerkOS account read it,
 * and so do the agents that are told which computer does what: it is one line, with nothing a person cannot see.
 */
import { shortNodeName } from './projects-across-nodes'
import { withoutUnseen } from './unseen'

/** The longest name a computer can have. Every place that keeps one holds this many. */
export const COMPUTER_NAME_MOST = 60

/**
 * @returns the name as it is kept: one line of what can be seen, at most 60 characters. Empty when nothing is left,
 *   which means the system's own name stands. The middle dot goes: the window joins a name and a version with it.
 */
export function cleanComputerName(value: string): string {
  const clean = withoutUnseen(value).replace(/·/g, '-').replace(/\s+/g, ' ').trim()
  // By whole characters, so a name is never cut through one.
  return [...clean].slice(0, COMPUTER_NAME_MOST).join('').trim()
}

/**
 * Whether two names would be taken for the same computer. Agents and plans call a computer by its whole name or by
 * its short one ("Julio's Studio" is also "Studio"), in any case: two computers that share either cannot be told apart.
 */
export function sameComputer(a: string, b: string): boolean {
  const forms = (name: string): string[] => [name, shortNodeName(name)].map(each => each.trim().toLowerCase()).filter(each => each !== '')
  const mine = forms(a)
  return forms(b).some(each => mine.includes(each))
}

/**
 * The computers this one works with through others, without a link of its own to them: two laptops linked to the
 * same desktop see each other in the plans, and must not share a name either.
 * @param roster - every computer as it last announced itself, with the computers it reaches now.
 * @param selfId - this computer.
 * @param reached - the computers this one reaches now.
 * @returns the names of every other computer reachable from here through computers that are online. A computer
 *   that is switched off is on nobody's list, so one that is gone for good never holds a name.
 */
export function namesInReach(roster: ReadonlyArray<{ nodeId: string; name: string; reachable?: readonly string[] | undefined }>, selfId: string, reached: Iterable<string>): string[] {
  const known = new Map(roster.map(node => [node.nodeId, node]))
  const seen = new Set<string>([selfId])
  const waiting = [...reached]
  const names: string[] = []
  while (waiting.length > 0) {
    const id = waiting.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = known.get(id)
    if (node === undefined) continue
    names.push(node.name)
    waiting.push(...(node.reachable ?? []))
  }
  return names
}

