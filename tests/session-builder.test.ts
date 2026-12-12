import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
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
      local: false, scope: 'coordinate' as const, deviceId: device.id, mcp: true, buildTasks: device.buildTasks,
      pickFolder: async () => undefined, openExternal: async () => undefined,
    }
    const api = createApi(ctx, { ...host, workProjectId: project.id })
    const wrongProject = createApi(ctx, { ...host, workProjectId: other.id })
    const wrongDevice = createApi(ctx, { ...host, workProjectId: project.id, deviceId: 'other-device' })
    const revoked = createApi(ctx, { ...host, workProjectId: project.id, buildTasks: false })
    const disconnected = createApi(ctx, { ...host, workProjectId: project.id })
    disconnected.dispose()
    try {
      const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'session', model: device.id, instructions: '' })

      const next = api.handlers['work.next']!
      const handIn = api.handlers['work.handIn']!
      const handInExact = api.handlers['work.handInExact']!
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
        expect.assert('assignmentId' in order && typeof order.assignmentId === 'string', 'The Task worker should receive an opaque assignment ID.')
        expect(order.assignmentId).toMatch(/^[0-9a-f-]{36}$/)
        expect(next()).toEqual(order)
        return { folder: order.folder, assignmentId: order.assignmentId }
      }
      const expectReview = async (folder: string, result: string, menu: string) => {
        await expect.poll(() => ({
          task: ctx.projects.task(task.id),
          working: ctx.work.states().some(state => state.taskId === task.id),
        }), { timeout: 10_000 }).toMatchObject({ task: { status: 'Review', result }, working: false })
        expect(git('show', `${await reviewedTree(folder)}:menu.txt`)).toBe(menu)
      }

      ctx.work.start(task.id, { kind: 'person' })
      const first = await takeOrder(task.id, prompt)
      writeFileSync(join(first.folder, 'menu.txt'), 'Soup\n')
      expect(handIn('Wrote the lunch menu.')).toBeUndefined()
      await expectReview(first.folder, 'Wrote the lunch menu.', 'Soup')

      const note = 'Add the price for the soup.'
      ctx.work.sendBack(task.id, note, 'person')
      const revision = await takeOrder(task.id, note)
      expect(revision.folder).toBe(first.folder)
      expect(revision.assignmentId).not.toBe(first.assignmentId)
      expect(readFileSync(join(revision.folder, 'menu.txt'), 'utf8')).toBe('Soup\n')
      expect(() => handInExact(first.assignmentId, 'A delayed summary.')).toThrow('does not match')
      for (const another of [wrongProject, wrongDevice, revoked, disconnected]) {
        expect(() => another.handlers['work.handInExact']!(revision.assignmentId, 'Wrong authority.')).toThrow()
      }
      const ownership = vi.spyOn(ctx.projects, 'owns').mockReturnValue(false)
      try {
        expect(() => handInExact(revision.assignmentId, 'The owner changed.')).toThrow('does not match')
      } finally { ownership.mockRestore() }
      const olderRun = ctx.work.states().map(run => run.taskId === task.id ? { ...run, runId: 'superseded-run' } : run)
      const liveRuns = vi.spyOn(ctx.work, 'states').mockReturnValue(olderRun)
      try {
        expect(() => handInExact(revision.assignmentId, 'The run changed.')).toThrow('does not match')
      } finally { liveRuns.mockRestore() }
      expect(ctx.projects.task(task.id)?.status).toBe('In progress')
      expect(ctx.workOrders.open(agent.id)?.assignment?.id).toBe(revision.assignmentId)
      writeFileSync(join(revision.folder, 'menu.txt'), 'Soup $5\n')
      ctx.db.database.exec(`
        CREATE TEMP TRIGGER fail_task_worker_submission BEFORE INSERT ON task_worker_hand_ins
        BEGIN SELECT RAISE(ABORT, 'Synthetic hand-in persistence failure'); END
      `)
      try {
        expect(() => handInExact(revision.assignmentId, 'Added the soup price.')).toThrow('Synthetic hand-in persistence failure')
        expect(ctx.workOrders.open(agent.id)?.assignment?.id).toBe(revision.assignmentId)
      } finally { ctx.db.database.exec('DROP TRIGGER fail_task_worker_submission') }
      expect(handInExact(revision.assignmentId, 'Added the soup price.')).toEqual({
        status: 'submitted', assignmentId: revision.assignmentId, receiptState: 'pending',
      })
      expect(handInExact(revision.assignmentId, 'Added the soup price.')).toMatchObject({ receiptState: 'pending' })
      expect(() => handInExact(revision.assignmentId, 'A different summary.')).toThrow('does not match')
      await expectReview(revision.folder, 'Added the soup price.', 'Soup $5')
      expect(handInExact(revision.assignmentId, 'Added the soup price.')).toMatchObject({ receiptState: 'recorded' })

      const stopped = ctx.projects.createTask({
        projectId: project.id, agentId: agent.id, name: 'Write the drinks menu', prompt: 'List the drinks.',
      })
      ctx.work.start(stopped.id, { kind: 'person' })
      const stoppedOrder = await takeOrder(stopped.id, 'List the drinks.')
      writeFileSync(join(stoppedOrder.folder, 'drinks.txt'), 'Tea\n')
      ctx.work.stop(stopped.id, { kind: 'person' })
      expect(() => handInExact(stoppedOrder.assignmentId, 'Finished the drinks menu.')).toThrow('Take a work order first.')
      await expect.poll(() => ({
        status: ctx.projects.task(stopped.id)?.status,
        working: ctx.work.states().some(state => state.taskId === stopped.id),
      }), { timeout: 10_000 }).toEqual({ status: 'Backlog', working: false })
    } finally {
      api.dispose()
      wrongProject.dispose()
      wrongDevice.dispose()
      revoked.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
