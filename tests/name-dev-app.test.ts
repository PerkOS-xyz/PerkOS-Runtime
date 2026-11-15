import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error A plain script, run by npm before the app starts.
import { nameDevApp } from '../scripts/name-dev-app.mjs'

const mac = process.platform === 'darwin'
const read = (plist: string, key: string): string => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim()
const PLIST = (names: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.github.Electron</string>
${names}
</dict></plist>
`

describe.skipIf(!mac)('naming the bundle the app runs from', () => {
  let dir: string
  let plist: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perkos-name-')); plist = join(dir, 'Info.plist') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('writes the two names the system shows and leaves the rest alone', () => {
    writeFileSync(plist, PLIST('<key>CFBundleName</key><string>Electron</string><key>CFBundleDisplayName</key><string>Electron</string>'))
    expect(nameDevApp(plist)).toBe(true)
    expect(read(plist, 'CFBundleName')).toBe('PerkOS')
    expect(read(plist, 'CFBundleDisplayName')).toBe('PerkOS')
    expect(read(plist, 'CFBundleIdentifier')).toBe('com.github.Electron')
  })

  it('writes nothing when the bundle already has the name', () => {
    writeFileSync(plist, PLIST('<key>CFBundleName</key><string>PerkOS</string><key>CFBundleDisplayName</key><string>PerkOS</string>'))
    expect(nameDevApp(plist)).toBe(false)
  })

  it('gives the name to a bundle that had none', () => {
    writeFileSync(plist, PLIST(''))
    expect(nameDevApp(plist)).toBe(true)
    expect(read(plist, 'CFBundleName')).toBe('PerkOS')
    expect(read(plist, 'CFBundleDisplayName')).toBe('PerkOS')
  })
})
