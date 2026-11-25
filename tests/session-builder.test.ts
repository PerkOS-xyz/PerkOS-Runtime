import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { reviewedTree } from '../src/main/core/reviewer-merge'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as session from '../src/main/plugins/runtime-session'
import type { DeviceView } from '../src/shared/contract'
import { sharedData, testCheckout } from './shared-data'

it('takes an outside session task through Review and revision, and refuses hand-in after a stop', { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-session-builder-'))
  const ctx = new Context()
  const repo = join(dataDir, 'repo')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  try {
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    git('commit', '-qm', 'Initial', '--allow-empty')

    const device: DeviceView = {
      id: 'outside-session', name: 'Paired session', pairedAt: 0, online: true, mcp: true, buildTasks: true,
    }
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(session, { devices: () => [device] })
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })

    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Menu board' })
    ctx.projects.setFolder(project.id, testCheckout(dataDir, repo))
    ctx.projects.setAccess(project.id, 'full')
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other board' })
    const host = {
      local: false, scope: 'coordinate' as const, deviceId: device.id, buildTasks: device.buildTasks,
      pickFolder: async () => undefined, openExternal: async () => undefined,
    }
    const api = createApi(ctx, { ...host, workProjectId: project.id })
    const wrongProject = createApi(ctx, { ...host, workProjectId: other.id })
    try {
      const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'session', model: device.id, instructions: '' })

      const next = api.handlers['work.next']!
      const handIn = api.handlers['work.handIn']!
      const prompt = 'Write a lunch menu in menu.txt.'
      const task = ctx.projects.createTask({ projectId: project.id, agentId: agent.id, name: 'Write the menu', prompt })
      const takeOrder = async (taskId: string, instructions: string) => {
        await expect.poll(() => ({
          offered: ctx.workOrders.open(agent.id) !== undefined,
          status: ctx.projects.task(taskId)?.status,
          error: ctx.projects.task(taskId)?.error,
        }), { timeout: 10_000 }).toEqual({ offered: true, status: 'In progress', error: undefined })
        expect(wrongProject.handlers['work.next']!()).toBeNull()
        expect(ctx.workOrders.open(agent.id)?.takenAt).toBeUndefined()
        const order = next()
        expect.assert(typeof order === 'object' && order !== null && 'folder' in order && typeof order.folder === 'string',
          'The paired device should receive a work order with a folder.')
        expect(order.folder).toBe(ctx.projects.task(taskId)?.worktree)
        expect(order.folder).not.toBe(repo)
        expect(order).toMatchObject({
          agent: { id: agent.id, name: agent.name },
          instructions: expect.stringContaining(instructions),
        })
        return order.folder
      }
      const expectReview = async (folder: string, result: string, menu: string) => {
        await expect.poll(() => ({
          task: ctx.projects.task(task.id),
          working: ctx.work.states().some(state => state.taskId === task.id),
        }), { timeout: 10_000 }).toMatchObject({ task: { status: 'Review', result }, working: false })
        expect(git('show', `${await reviewedTree(folder)}:menu.txt`)).toBe(menu)
      }

      ctx.work.start(task.id, { kind: 'person' })
      const folder = await takeOrder(task.id, prompt)
      writeFileSync(join(folder, 'menu.txt'), 'Soup\n')
      handIn('Wrote the lunch menu.')
      await expectReview(folder, 'Wrote the lunch menu.', 'Soup')

      const note = 'Add the price for the soup.'
      ctx.work.sendBack(task.id, note, 'person')
      const revision = await takeOrder(task.id, note)
      expect(revision).toBe(folder)
      expect(readFileSync(join(revision, 'menu.txt'), 'utf8')).toBe('Soup\n')
      writeFileSync(join(revision, 'menu.txt'), 'Soup $5\n')
      handIn('Added the soup price.')
      await expectReview(revision, 'Added the soup price.', 'Soup $5')

      const stopped = ctx.projects.createTask({
        projectId: project.id, agentId: agent.id, name: 'Write the drinks menu', prompt: 'List the drinks.',
      })
      ctx.work.start(stopped.id, { kind: 'person' })
      const stoppedFolder = await takeOrder(stopped.id, 'List the drinks.')
      writeFileSync(join(stoppedFolder, 'drinks.txt'), 'Tea\n')
      ctx.work.stop(stopped.id, { kind: 'person' })
      expect(() => handIn('Finished the drinks menu.')).toThrow('Take a work order first.')
      await expect.poll(() => ({
        status: ctx.projects.task(stopped.id)?.status,
        working: ctx.work.states().some(state => state.taskId === stopped.id),
      }), { timeout: 10_000 }).toEqual({ status: 'Backlog', working: false })
    } finally {
      api.dispose()
      wrongProject.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
