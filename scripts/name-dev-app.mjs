// Running from source, macOS names the app after the bundle it starts from, and that is Electron's own: the menu
// bar, the Dock and the system's questions say "Electron". This gives that bundle PerkOS's name before the app
// starts. It only writes two names in the bundle's Info.plist: the program itself, what it may do and where the
// app keeps its data stay as they were. An installed app is named when it is packaged and never comes here.
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEV_APP_NAME = 'PerkOS'
const KEYS = ['CFBundleName', 'CFBundleDisplayName']

/**
 * @param plist - the bundle's Info.plist.
 * @param name - what the system should call the app.
 * @returns whether anything was written: false when it already had the name.
 */
export function nameDevApp(plist, name = DEV_APP_NAME) {
  let wrote = false
  for (const key of KEYS) {
    let current = ''
    try {
      current = execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      // A bundle without that name gets it.
    }
    if (current === name) continue
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', name, plist], { stdio: 'ignore' })
    wrote = true
  }
  return wrote
}

/** @returns the Info.plist of the Electron this project runs from, or undefined off macOS or when it is not there. */
function devPlist() {
  if (process.platform !== 'darwin') return undefined
  try {
    const electron = dirname(createRequire(import.meta.url).resolve('electron/package.json'))
    const plist = join(electron, 'dist', 'Electron.app', 'Contents', 'Info.plist')
    return existsSync(plist) ? plist : undefined
  } catch {
    return undefined
  }
}

/** @returns whether this file is the one node was asked to run, also when it was reached through a link. */
function ranDirectly() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (ranDirectly()) {
  // Naming the app must never keep it from starting.
  try {
    const plist = devPlist()
    if (plist !== undefined && nameDevApp(plist)) console.log(`The app's bundle is now called ${DEV_APP_NAME}.`)
  } catch (error) {
    console.warn(`The app keeps Electron's name in the menu bar: ${error instanceof Error ? error.message : String(error)}`)
  }
}
