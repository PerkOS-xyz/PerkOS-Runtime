/**
 * What Sparky is told, in his own chat, about who he talks to and the computer he is on, so that an answer
 * starts from them: the person's name, the chip and memory, what answers on it now, and what is one press
 * away. Built from what the app already holds; nothing is looked up for it.
 */
import type { RuntimeStatus } from './contract'
import { answers } from './setup'

/** What the profile holds where the person gave no name and the computer account's name could not be read: not a name to call them by. */
export const NO_NAME = 'You'

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * @param name - the person's name as the profile holds it: the one they gave, or else the computer account's, as the window greets them.
 * @param runtimes - the last status of everything this computer can think with.
 * @param runs - the runtime that answers this turn.
 * @returns the lines for Sparky, or nothing when none of it is known yet.
 */
export function personAndComputer(name: string, runtimes: readonly RuntimeStatus[], runs?: string): string {
  const lines: string[] = []
  const called = flat(name).slice(0, 60)
  if (called !== '' && called !== NO_NAME) lines.push(`The person you are talking to is called ${called}.`)
  const computer = runtimes.find(status => status.builtin !== undefined)?.builtin?.computer
  if (computer !== undefined) {
    const chip = computer.chip ?? (computer.appleSilicon ? 'Apple Silicon' : computer.arch)
    lines.push(`This computer: ${[chip, `${Math.round(computer.memoryGb)} GB of memory`, computer.system].join(', ')}.`)
  }
  const ready = runtimes.filter(answers)
  if (ready.length > 0) lines.push(`What can answer on it now: ${ready.map(status => status.label).join(', ')}.`)
  const mine = runs === undefined ? undefined : runtimes.find(status => status.id === runs)
  if (mine !== undefined) lines.push(`What you think with now: ${mine.label}.`)
  // A subscription the person is signed in to answers nothing until it is connected: one press, worth saying.
  // It is said only while its card offers that press, and with what the press does and does not do.
  for (const status of runtimes) {
    if (status.cli?.installed !== true || !status.cli.signedIn || status.cli.connected) continue
    const button = status.actions.find(action => action.id === 'connect')?.label
    if (button === undefined) continue
    lines.push(`${status.label} is already installed and signed in on this computer, but it is not connected to the app yet. One press at the computer itself connects it: ${button}, on its card in Settings, Models. After that an agent uses it once it is chosen under Runs on, and you with the switch in your box on Home.`)
  }
  return lines.join('\n')
}
