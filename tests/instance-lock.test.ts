import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { acquireInstanceLock, instanceLockPath } from '../src/main/instance-lock'
const folders: string[] = []
const folder = () => { const dir = mkdtempSync(join(tmpdir(), 'perkos-lock-')); folders.push(dir); return dir }
afterEach(() => { vi.restoreAllMocks(); folders.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })) })
it('rejects a second copy until the owner releases the folder', () => {
  const dir = folder()
  const release = acquireInstanceLock(dir)!
  expect(release).toBeTypeOf('function')
  expect(acquireInstanceLock(dir)).toBeUndefined()
  release()
  expect(acquireInstanceLock(dir)).toBeTypeOf('function')
})
it('takes over a stale lock from a dead PID', () => {
  const dir = folder()
  writeFileSync(instanceLockPath(dir), '2147483647')
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('dead'), { code: 'ESRCH' }) })
  expect(acquireInstanceLock(dir)).toBeTypeOf('function')
})
it('preserves a live owner when probing is denied', () => {
  const dir = folder()
  writeFileSync(instanceLockPath(dir), '123')
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
  expect(acquireInstanceLock(dir)).toBeUndefined()
})
