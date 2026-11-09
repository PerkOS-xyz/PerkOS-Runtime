/**
 * A folder typed by its path, from a device with no folder picker (the
 * person's phone, another computer). It is checked on the computer that owns
 * it: absolute, there, and a folder. Each refusal is a sentence the person can
 * act on.
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/**
 * @param home - the computer's home folder.
 * @returns a path to show as an example of a full path.
 */
export function folderExample(home = homedir()): string {
  return join(home, 'Projects')
}

/**
 * Check a typed folder path.
 * @param typed - what the person typed; a leading `~` stands for the home folder.
 * @param home - the computer's home folder.
 * @returns the folder's full path, tidied (no trailing slash, no `..`).
 * @throws when it is empty, not a full path, missing, not a folder or cannot be opened.
 */
export function checkFolderPath(typed: string, home = homedir()): string {
  const trimmed = typed.trim()
  if (trimmed === '') throw new Error(`Type the folder's full path, such as ${folderExample(home)}.`)
  // The home folder by its usual shorthand, as a terminal would read it.
  const expanded = trimmed === '~' ? home : /^~[\\/]/.test(trimmed) ? join(home, trimmed.slice(2)) : trimmed
  if (!isAbsolute(expanded)) throw new Error(`Type the full path from the top, such as ${folderExample(home)}, not ${trimmed}.`)
  const folder = resolve(expanded)
  let found: ReturnType<typeof statSync>
  try {
    found = statSync(folder, { throwIfNoEntry: false })
  } catch {
    throw new Error(`PerkOS cannot open ${folder}. Check that this computer's user may read it.`)
  }
  if (found === undefined) throw new Error(`There is no folder at ${folder} on this computer. Check the spelling, or create the folder first.`)
  if (!found.isDirectory()) throw new Error(`${folder} is a file, not a folder. Type the folder that holds it.`)
  return folder
}
