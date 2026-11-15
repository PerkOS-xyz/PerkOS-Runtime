/**
 * What the app calls the person until they say: their first name as the computer account has it, or else the
 * account's short name. It is only a proposal; the first run asks, and Settings changes it.
 */
import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { withoutUnseen } from '../../shared/unseen'

/** The most a proposed name holds: the profile's own limit. */
const MOST = 60

const capitalized = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1)

/**
 * @param full - the account's full name, such as "Ana Maria Lopez"; empty when the system gives none.
 * @param short - the account's short name, such as "ana".
 * @returns the name to propose: the first word of the full name, or else the short name, starting with a capital.
 */
export function proposedName(full: string, short: string): string {
  // "Lopez, Ana" and "Dr. Ana Lopez" still give a word to start from, without the mark after it.
  const first = (withoutUnseen(full).trim().split(/\s+/)[0] ?? '').replace(/[,.;:]+$/, '')
  // Cut by whole characters, so a name in any script stays readable.
  return capitalized([...(first === '' ? withoutUnseen(short).trim() : first)].slice(0, MOST).join(''))
}

/** @returns the account's full name where the system has a quick way to say it; empty anywhere else. */
function fullName(): string {
  if (process.platform !== 'darwin') return ''
  try {
    return execFileSync('/usr/bin/id', ['-F'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return ''
  }
}

/** @returns the name to start with; empty where the account is hidden, and the profile then starts as "You". */
export function accountName(): string {
  let short = ''
  try {
    short = userInfo().username
  } catch {
    // Some sandboxes hide the account.
  }
  return proposedName(fullName(), short)
}
