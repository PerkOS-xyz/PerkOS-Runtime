import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { runtimeDataPaths } from '../src/main/runtime-data-path'

it.each(['Library/Application Support', '.config', 'xdg-config', 'AppData/Roaming'])('preserves the PerkOS Bot storage identity under %s', base => {
  const appData = resolve('home', base)
  const dataDir = join(appData, 'PerkOS Bot', 'data')
  expect(runtimeDataPaths(appData, undefined)).toEqual({ dataDir, electronDir: join(dataDir, 'electron') })
})

it('keeps a disposable override independent of the existing default profile', () => {
  const home = mkdtempSync(join(tmpdir(), 'perkos-data-path-'))
  try {
    const appData = join(home, '.config')
    const { dataDir: existing } = runtimeDataPaths(appData, undefined)
    mkdirSync(existing, { recursive: true })
    writeFileSync(join(existing, 'existing-profile'), 'existing')
    const dataDir = join(home, 'staging smoke')
    const paths = runtimeDataPaths(appData, dataDir)
    expect(paths).toEqual({ dataDir, electronDir: join(dataDir, 'electron') })
    mkdirSync(paths.electronDir, { recursive: true })
    expect(readdirSync(paths.dataDir)).toEqual(['electron'])
    expect(readdirSync(existing)).toEqual(['existing-profile'])
  } finally {
    rmSync(home, { force: true, recursive: true })
  }
})

it('resolves relative overrides the same way as the source runtime', () => {
  expect(runtimeDataPaths('/config', './relative-profile').dataDir).toBe(resolve('./relative-profile'))
})
