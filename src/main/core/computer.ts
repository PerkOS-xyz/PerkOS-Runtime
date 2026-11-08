/** This computer's name, as the person sees it in the system settings. */
import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'

let cached: string | undefined

/** @returns the computer's name, such as "Julio's Mac Studio", or its network name. */
export function computerName(): string {
  if (cached !== undefined) return cached
  let name = ''
  if (process.platform === 'darwin') {
    try {
      name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim()
    } catch {
      // No name set: the network name below stands in.
    }
  }
  cached = name !== '' ? name : hostname().replace(/\.local$/i, '')
  return cached
}
