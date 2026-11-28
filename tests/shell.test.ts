import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runArgv } from '../src/main/core/shell'

let cwd: string
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'perkos shell ')) })
afterEach(() => { rmSync(cwd, { recursive: true, force: true }) })

it('starts an executable with literal arguments and a working directory that has spaces', async () => {
  const args = ['a path with spaces', 'say "hello" | & echo']
  const result = await runArgv([process.execPath, '-p', 'JSON.stringify(process.argv.slice(1))', '--', ...args], {
    cwd, signal: new AbortController().signal, timeoutMs: 5_000,
  })
  expect(result.code).toBe(0)
  expect(JSON.parse(result.output)).toEqual(args)
})

it('stops the child and its descendants when the command times out', async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', windowsHide: true });
    child.on('spawn', () => console.log(child.pid));
    setTimeout(() => {}, 8000);
  `
  const result = await runArgv([process.execPath, '-e', script], {
    cwd, signal: new AbortController().signal, timeoutMs: 2_000,
  })
  expect(result.timedOut).toBe(true)
  const pid = Number(result.output.trim())
  expect(pid).toBeGreaterThan(0)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/))
}, 10_000)
