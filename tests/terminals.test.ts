import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Terminals } from '../src/main/core/terminals'

let ctx: Context
let folder: string

beforeEach(async () => {
  // Exercise a real login shell without loading the host's personal zsh setup.
  vi.stubEnv('SHELL', '/bin/sh')
  folder = mkdtempSync(join(tmpdir(), 'perkos terminal '))
  ctx = new Context()
  await ctx.plugin(Terminals)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})

it('runs the person\'s shell in a folder with spaces and streams what it prints', async () => {
  const windows = process.platform === 'win32'
  if (windows) vi.stubEnv('ComSpec', join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'))
  let output = ''
  let ended: number | undefined
  ctx.on('terminal/data', (_id, data) => {
    output += data
  })
  ctx.on('terminal/exit', (_id, code) => {
    ended = code
  })
  const id = ctx.terminals.open(folder, 80, 24)
  ctx.terminals.write(id, windows ? 'cd & echo perkos-%PROCESSOR_ARCHITECTURE% & exit\r' : 'pwd; echo perkos-$((40+2)); exit\r')
  for (let i = 0; i < 400 && ended === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(output).toContain(windows ? `perkos-${process.env['PROCESSOR_ARCHITECTURE']}` : 'perkos-42')
  expect(output).toContain(basename(folder))
  expect(ended).toBe(0)
})
