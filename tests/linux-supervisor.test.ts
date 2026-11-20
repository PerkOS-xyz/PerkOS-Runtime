import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const supervisor = fileURLToPath(new URL('../scripts/linux/perkos-app-supervisor', import.meta.url))
let dataDir: string
let note: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-linux-supervisor-'))
  note = join(dataDir, 'start note')
})

afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

function decision(sessionAge: number): number | null {
  // Source the decision in isolation. No supervisor loop or app is launched.
  const result = spawnSync('bash', ['-c', 'source "$1"; should_start "$2"', 'test', supervisor, String(sessionAge)], {
    env: { ...process.env, PERKOS_DATA_DIR: dataDir, PERKOS_START_NOTE: note },
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  expect(result.stderr).toBe('')
  return result.status
}

describe('Linux supervisor startup decision', () => {
  it('starts in a new graphical session', () => {
    expect(decision(0)).toBe(0)
    expect(decision(179)).toBe(0)
    expect(decision(180)).toBe(1)
  })

  it('leaves the app closed after a clean stop outside startup', () => {
    writeFileSync(join(dataDir, 'last-run.json'), '{}')
    expect(decision(300)).toBe(1)
    expect(decision(-1)).toBe(1)
  })

  it('starts after a crash and leaves a live app alone', () => {
    writeFileSync(join(dataDir, 'running.json'), '{}')
    expect(decision(-1)).toBe(0)
    writeFileSync(join(dataDir, 'runtime.pid'), String(process.pid))
    expect(decision(-1)).toBe(1)
  })

  it('consumes an explicit start note once', () => {
    writeFileSync(note, '')
    expect(decision(-1)).toBe(0)
    expect(existsSync(note)).toBe(false)
    expect(decision(-1)).toBe(1)
  })
})
