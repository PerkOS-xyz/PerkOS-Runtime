import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { githubReachable, runAgentAccess } from '../src/main/core/agent-access'
import { agentAccessLines } from '../src/shared/agent-access'
import type { Project } from '../src/shared/contract'

vi.unmock('../src/main/core/agent-access')

it('reports one row per item and gives a fix for each failure', () => {
  expect(agentAccessLines({ at: 1, folderReady: true, passed: { read: true, edit: false, run: false, commit: true, github: false } })).toEqual([
    'Read a file · Passed',
    'Edit a file · Failed. Allow the agent to edit files in the task folder.',
    'Run project check · Failed. Configure a short project check, install its dependencies and allow the command in Project settings.',
    'Commit on a branch · Passed',
    'Reach GitHub · Failed. Check this computer’s network access to github.com.',
  ])
})

it('asks GitHub without reading or forwarding credentials and discards errors and responses', async () => {
  const original = process.env
  const token = 'credential-kept-by-the-host'
  const read = vi.fn()
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce({ ok: true, get body() { throw new Error(token) } } as unknown as Response)
    .mockRejectedValueOnce(new Error(token))
  const env = vi.spyOn(process, 'env', 'get')
  env.mockImplementation(() => new Proxy(original, {
    get(target, key) {
      if (typeof key === 'string' && /^(?:GH|GITHUB).*TOKEN$/.test(key)) {
        read(key)
        return token
      }
      return Reflect.get(target, key)
    },
  }))
  try {
    const stop = new AbortController().signal
    const turn = vi.fn()
    const probe = (signal: AbortSignal) => githubReachable(signal, request)
    const passed = await runAgentAccess(undefined, '', stop, turn, probe)
    const failed = await runAgentAccess(undefined, '', stop, turn, probe)
    expect(passed.passed.github).toBe(true)
    expect(failed.passed.github).toBe(false)
    expect(request).toHaveBeenCalledWith('https://github.com/', {
      credentials: 'omit', method: 'HEAD', redirect: 'error', signal: expect.any(AbortSignal),
    })
    expect(read).not.toHaveBeenCalled()
    expect(turn).not.toHaveBeenCalled()
    expect(JSON.stringify([passed, failed, request.mock.calls])).not.toContain(token)
  } finally {
    env.mockRestore()
  }
})

it('checks the agent’s actual edit and commit in an independent checkout and removes it', async () => {
  const original = mkdtempSync(join(tmpdir(), 'perkos-access-original-'))
  const copies = mkdtempSync(join(tmpdir(), 'perkos-access-copies-'))
  const git = (folder: string, ...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  const commit = (folder: string) => git(folder, '-c', 'user.name=Access Test', '-c', 'user.email=access@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test')
  try {
    git(original, 'init', '-b', 'main')
    writeFileSync(join(original, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node --version' } }))
    git(original, 'add', 'package.json')
    commit(original)
    writeFileSync(join(original, '.env'), 'GH_TOKEN=not-in-a-task-checkout')
    const project = { folder: original, access: 'ask', allow: ['git status'] } as Project
    const turn = vi.fn(async (prompt, workspace, _signal, onTool) => {
      const file = /Read (perkos-access-[\w-]+\.txt)/.exec(prompt)![1]!
      expect(workspace).toMatchObject({ access: 'ask', allow: ['git status', 'npm run typecheck'] })
      expect(workspace.folder).not.toBe(original)
      expect(git(workspace.folder, 'remote')).toBe('')
      expect(existsSync(join(workspace.folder, '.env'))).toBe(false)
      const path = join(workspace.folder, file)
      const nonce = readFileSync(path, 'utf8')
      expect(prompt).not.toContain(nonce.trim())
      writeFileSync(path, 'PerkOS access check complete\n')
      execFileSync('npm', ['run', 'typecheck'], { cwd: workspace.folder })
      onTool({ id: 'npm', name: 'bash', title: '$ npm run typecheck', state: 'done' })
      git(workspace.folder, 'add', file)
      commit(workspace.folder)
      return nonce + 'credential-kept-by-the-host'
    })
    const result = await runAgentAccess(project, copies, new AbortController().signal, turn, async () => true)
    expect(turn).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ folderReady: true, passed: { read: true, edit: true, run: true, commit: true, github: true } })
    expect(JSON.stringify(result)).not.toContain('credential-kept-by-the-host')
    expect(git(original, 'branch', '--list')).toBe('* main')
    expect(readdirSync(copies)).toEqual([])
  } finally {
    rmSync(original, { recursive: true, force: true })
    rmSync(copies, { recursive: true, force: true })
  }
})
