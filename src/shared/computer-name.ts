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

