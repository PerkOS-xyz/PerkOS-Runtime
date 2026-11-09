import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkFolderPath, folderExample } from '../src/main/core/folder-path'

let home: string
let site: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'perkos-path-'))
  site = join(home, 'Projects', 'cafe-site')
  mkdirSync(site, { recursive: true })
  writeFileSync(join(site, 'package.json'), '{}')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('checkFolderPath', () => {
  it('takes a full path to a folder, tidied', () => {
    expect(checkFolderPath(site, home)).toBe(site)
    expect(checkFolderPath(`  ${site}/  `, home)).toBe(site)
    expect(checkFolderPath(join(site, '..', 'cafe-site'), home)).toBe(site)
  })

  it('reads ~ as the home folder', () => {
    expect(checkFolderPath('~', home)).toBe(home)
    expect(checkFolderPath('~/Projects/cafe-site', home)).toBe(site)
  })

  it('asks for a path when nothing was typed, with the home folder as the example', () => {
    expect(() => checkFolderPath('   ', home)).toThrow(`Type the folder's full path, such as ${folderExample(home)}.`)
  })

  it('refuses a relative path', () => {
    expect(() => checkFolderPath('Projects/cafe-site', home)).toThrow(/full path from the top/)
  })

  it('refuses a folder that is not there', () => {
    expect(() => checkFolderPath(join(home, 'nowhere'), home)).toThrow(/There is no folder at .*nowhere on this computer/)
  })

  it('refuses a file', () => {
    expect(() => checkFolderPath(join(site, 'package.json'), home)).toThrow(/is a file, not a folder/)
  })
})
