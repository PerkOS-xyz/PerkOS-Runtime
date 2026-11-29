import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { githubReachable, runAgentAccess } from '../src/main/core/agent-access'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as router from '../src/main/plugins/router'
import { agentAccessBlock, agentAccessLines, readAgentAccess } from '../src/shared/agent-access'
import type { Project } from '../src/shared/contract'
import { accessProbeFile, accessProbeFolders } from './agent-access.setup'
import { sharedData } from './shared-data'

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

it.each([true, false])('makes the agent free to take a plain-folder task only when it can edit (%s)', async canEdit => {
  const { dataDir, original, copies, dispose } = accessProbeFolders()
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Brakes)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
    await ctx.plugin(router, { dataDir })
    const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'claude-code', model: '', instructions: '' })
    const draft = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Plain project' })
    const project = ctx.projects.setFolder(draft.id, original)
    const task = ctx.projects.createTask({ name: 'Update the theme', projectId: project.id, ownerNode: ctx.nodes.self().id })
    mkdirSync(join(original, 'theme'))
    const page = join('theme', 'page.txt')
    writeFileSync(join(original, page), 'Original theme')
    if (process.platform !== 'win32') symlinkSync(join(original, page), join(original, 'page-link'))

    const turn = vi.fn<Parameters<typeof runAgentAccess>[3]>(async (prompt, workspace) => {
      const probe = join(workspace.folder, accessProbeFile(prompt))
      expect(workspace.folder).not.toBe(original)
      expect(existsSync(join(workspace.folder, '.git'))).toBe(false)
      expect(existsSync(join(workspace.folder, 'page-link'))).toBe(false)
      expect(readFileSync(join(workspace.folder, page), 'utf8')).toBe('Original theme')
      expect(prompt).not.toMatch(/commit|Run this exact command/)
      const nonce = readFileSync(probe, 'utf8')
      if (canEdit) {
        writeFileSync(join(workspace.folder, page), 'Changed theme')
        writeFileSync(probe, 'PerkOS access check complete\n')
      }
      return nonce
    })
    const result = await runAgentAccess(project, copies, new AbortController().signal, turn, async () => true)
    expect(turn).toHaveBeenCalledOnce()
    expect(result).toMatchObject({
      folderReady: true, passed: { read: true, edit: canEdit, run: false, commit: false, github: true },
      skipped: { run: true, commit: true },
    })
    const saved = readAgentAccess(JSON.parse(JSON.stringify(result)))
    expect(saved).toEqual(result)
    const lines = agentAccessLines(result)
    expect(lines).toContain('Run project check · Skipped. This project has no check configured.')
    expect(lines).toContain('Commit on a branch · Skipped. This project folder has no Git repository.')
    ctx.bots.saveAccessCheck(agent.id, saved!)
    const builder = ctx.router.status().builders.find(each => each.id === agent.id)
    expect(builder?.free).toBe(canEdit)
    expect(builder?.buildAccessNotice).toBe(canEdit ? undefined : 'Access check failed for editing files.')
    expect(ctx.router.pick(task)?.builder.id).toBe(canEdit ? agent.id : undefined)
    expect(readFileSync(join(original, page), 'utf8')).toBe('Original theme')
    expect(readdirSync(copies)).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    dispose()
  }
})

it.each([
  ['disallowed', JSON.stringify({ checks: ['./custom-check'] })],
  ['unreadable', '{'],
])('keeps the run failure when a plain folder has a %s check configuration', async (_reason, config) => {
  const { original, copies, dispose } = accessProbeFolders()
  try {
    writeFileSync(join(original, 'perkos.json'), config)
    const turn: Parameters<typeof runAgentAccess>[3] = async (prompt, workspace) => {
      const probe = join(workspace.folder, accessProbeFile(prompt))
      const nonce = readFileSync(probe, 'utf8')
      writeFileSync(probe, 'PerkOS access check complete\n')
      return nonce
    }
    const result = await runAgentAccess({ folder: original } as Project, copies, new AbortController().signal, turn, async () => true)
    expect(result.skipped).toEqual({ commit: true })
    expect(agentAccessBlock(result)).toBe('Access check failed for running the project check.')
  } finally {
    dispose()
  }
})

it.each([true, false])('checks the edit, configured check and commit in an independent checkout (run succeeded: %s)', async runSucceeded => {
  const { original, copies, dispose } = accessProbeFolders()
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
      const file = accessProbeFile(prompt)
      expect(workspace).toMatchObject({ access: 'ask', allow: ['git status', 'npm run typecheck'] })
      expect(workspace.folder).not.toBe(original)
      expect(git(workspace.folder, 'remote')).toBe('')
      expect(existsSync(join(workspace.folder, '.env'))).toBe(false)
      const path = join(workspace.folder, file)
      const nonce = readFileSync(path, 'utf8')
      expect(prompt).not.toContain(nonce.trim())
      expect(prompt).toContain('Run this exact command by itself: "npm run typecheck".')
      expect(prompt).toContain(`Stage only ${file} and commit it on the current branch`)
      writeFileSync(path, 'PerkOS access check complete\n')
      if (runSucceeded) {
        execFileSync('npm', ['run', 'typecheck'], { cwd: workspace.folder })
        onTool({ id: 'npm', name: 'bash', title: '$ npm run typecheck', state: 'done' })
      } else {
        onTool({ id: 'npm', name: 'bash', title: '$ npm run typecheck', state: 'failed' })
      }
      git(workspace.folder, 'add', file)
      commit(workspace.folder)
      return nonce + 'credential-kept-by-the-host'
    })
    const result = await runAgentAccess(project, copies, new AbortController().signal, turn, async () => true)
    expect(turn).toHaveBeenCalledOnce()
    expect(result).toEqual({ at: expect.any(Number), folderReady: true, passed: { read: true, edit: true, run: runSucceeded, commit: true, github: true } })
    expect(JSON.stringify(result)).not.toContain('credential-kept-by-the-host')
    expect(git(original, 'branch', '--list')).toBe('* main')
    expect(readdirSync(copies)).toEqual([])
  } finally {
    dispose()
  }
})
