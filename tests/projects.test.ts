import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-projects-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return ctx
}

const agent = { role: 'researcher', runtime: 'free', model: '', instructions: '' }

describe('businesses, projects and boards', () => {
  it('starts with one business, keeps agents in the business that is open, and Sparky in all of them', async () => {
    const ctx = await core()
    const [first] = ctx.orgs.list()
    expect(first).toMatchObject({ name: 'My business', isDefault: true })
    const [sparky] = ctx.bots.list()
    expect(sparky?.orgId).toBeUndefined()

    const scout = ctx.bots.create({ ...agent, name: 'Scout' })
    expect(scout.orgId).toBe(first?.id)
    const cafe = ctx.orgs.create('Two-Table Cafe')
    expect(ctx.orgs.active()).toBe(cafe.id)
    expect(ctx.bots.create({ ...agent, name: 'Barista' }).orgId).toBe(cafe.id)
    expect(() => ctx.orgs.create('  ')).toThrow('A business needs a name.')
    await ctx.fiber.dispose()

    const again = await core()
    expect(again.orgs.active()).toBe(cafe.id)
    expect(again.orgs.list().map(org => org.name)).toEqual(['My business', 'Two-Table Cafe'])
    await again.fiber.dispose()
  })

  it('keeps tasks on their project\'s board, for the business\'s agents or Sparky only', async () => {
    const ctx = await core()
    const home = ctx.orgs.active()
    const scout = ctx.bots.create({ ...agent, name: 'Scout' })
    const [sparky] = ctx.bots.list()
    const cafe = ctx.orgs.create('Two-Table Cafe')
    const barista = ctx.bots.create({ ...agent, name: 'Barista' })
    const launch = ctx.projects.create({ orgId: home, name: 'Launch day', goal: 'Open the doors on Friday.' })

    const boards: Array<[string, Task[]]> = []
    ctx.on('tasks/changed', (projectId, tasks) => {
      boards.push([projectId, tasks])
    })
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id, priority: 'High' })
    expect(menu).toMatchObject({ status: 'Backlog', priority: 'High', agentId: scout.id })
    expect(ctx.projects.createTask({ projectId: launch.id, name: 'Plan the week', agentId: sparky?.id }).agentId).toBe(sparky?.id)
    expect(() => ctx.projects.createTask({ projectId: launch.id, name: 'Pull shots', agentId: barista.id })).toThrow('Barista works for another business.')

    const moved = ctx.projects.updateTask(menu.id, { status: 'In progress', agentId: '' })
    expect(moved.status).toBe('In progress')
    expect(moved.agentId).toBeUndefined()
    expect(boards.at(-1)?.[0]).toBe(launch.id)
    expect(ctx.projects.board(launch.id).map(task => task.name)).toEqual(['Write the menu', 'Plan the week'])

    const other = ctx.projects.create({ orgId: cafe.id, name: 'Menu board' })
    expect(ctx.projects.board(other.id)).toEqual([])
    ctx.projects.remove(launch.id)
    expect(ctx.projects.board(launch.id)).toEqual([])
    expect(existsSync(join(dataDir, 'tasks.json'))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('moves agents saved before businesses into the first business, leaving Sparky in all of them', async () => {
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'free', model: '', instructions: '', createdAt: 1 },
      { id: 'b', name: 'Scout', role: 'researcher', avatar: 2, runtime: 'free', model: '', instructions: '', createdAt: 2 },
    ]))
    const ctx = await core()
    const [sparky, scout] = ctx.bots.list()
    expect(sparky?.orgId).toBeUndefined()
    expect(scout?.orgId).toBe(ctx.orgs.defaultOrg().id)
    expect(JSON.parse(readFileSync(join(dataDir, 'bots.json'), 'utf8'))[1].orgId).toBe(ctx.orgs.defaultOrg().id)
    await ctx.fiber.dispose()
  })
})

it('seeds merge limits and keeps edited policy in shared project settings', async () => {
  const ctx = await core()
  try {
    const plain = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Plain', goal: '' })
    const runtime = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'PerkOS Runtime', goal: '' })
    expect(plain).toMatchObject({ mergeSensitivePaths: ['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum'], mergeMaxLines: 600 })
    expect(runtime.mergeSensitivePaths).toEqual(['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum', 'src/main/core/git.ts', 'src/main/core/ship.ts', 'src/main/core/agent-env.ts', 'src/main/core/secrets.ts', 'src/main/plugins/runtime-subscriptions/vendors.ts', 'src/main/plugins/runtime-subscriptions/github.ts'])
    let changed = 0
    ctx.on('projects/changed', () => { changed++ })
    ctx.projects.setMergePolicy(plain.id, ['private/**'], 120)
    expect(ctx.projects.project(plain.id)).toMatchObject({ mergeSensitivePaths: ['private/**'], mergeMaxLines: 120 })
    expect(ctx.oplog.get(`project:${plain.id}`, 'project', plain.id)).toMatchObject({ mergeSensitivePaths: ['private/**'], mergeMaxLines: 120 })
    expect(changed).toBeGreaterThan(0)
    expect(() => ctx.projects.setMergePolicy(plain.id, [], -1)).toThrow('nonnegative integer')
  } finally { await ctx.fiber.dispose() }
})
