import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Terminals } from '../src/main/core/terminals'

let ctx: Context
let folder: string

beforeEach(async () => {
  // Exercise a real PTY without inheriting personal shell startup scripts.
  if (process.platform !== 'win32') {
    vi.stubEnv('SHELL', '/bin/sh')
    vi.stubEnv('ENV', '')
  }
  folder = mkdtempSync(join(tmpdir(), 'perkos-terminal-'))
  ctx = new Context()
  await ctx.plugin(Terminals)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})

it.skipIf(process.platform === 'win32')('runs the person\'s shell in the folder and streams what it prints', async () => {
  let output = ''
  let ended: number | undefined
  ctx.on('terminal/data', (_id, data) => {
    output += data
  })
  ctx.on('terminal/exit', (_id, code) => {
    ended = code
  })
  const id = ctx.terminals.open(folder, 80, 24)
  ctx.terminals.write(id, 'pwd; echo perkos-$((40+2)); exit\r')
  for (let i = 0; i < 400 && ended === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(output).toContain('perkos-42')
  expect(output).toContain(folder.split('/').pop())
  expect(ended).toBe(0)
})
