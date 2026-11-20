import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeStatus, StartupCheck } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Checks, describeRuntimes } from '../src/main/core/checks'
import { Connections } from '../src/main/core/connections'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { Work } from '../src/main/core/work'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-checks-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: { available: async () => true, encrypt: async plain => Buffer.from(plain), decrypt: async data => data.toString() } })
  await ctx.plugin(Connections, { dataDir })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
  await ctx.plugin(Checks)
  return ctx
}

const status = (label: string, state: RuntimeStatus['state']): RuntimeStatus => ({ id: label, label, where: '', local: true, state, detail: '', models: [], defaultModel: '', actions: [] })

describe('startup checks', () => {
  it('ends quietly when the app closes before the checks finish', async () => {
    const ctx = await core()
    let answer: (statuses: RuntimeStatus[]) => void = () => undefined
    vi.spyOn(ctx.runtimes, 'statuses').mockReturnValue(new Promise(resolve => { answer = resolve }))
    // The app starts the run and does not wait for it.
    const run = ctx.checks.run()
    await new Promise(resolve => setTimeout(resolve, 0))
    await ctx.fiber.dispose()
    answer([status('Ollama', 'ready')])
    await expect(run).resolves.toBeUndefined()
  })

  it('reports each check as it finishes and recovers work the app closed on', async () => {
    const first = await core()
    const scout = first.bots.create({ name: 'Scout', role: 'researcher', runtime: 'none', model: '', instructions: '' })
    const project = first.projects.create({ orgId: first.orgs.active(), name: 'Launch day' })
    const menu = first.projects.createTask({ projectId: project.id, name: 'Write the menu', agentId: scout.id, status: 'In progress' })
    const drag = first.projects.createTask({ projectId: project.id, name: 'Moved by hand', status: 'In progress' })
    await first.fiber.dispose()
    // The last session closed while Scout worked on the menu.
    writeFileSync(join(dataDir, 'work.json'), JSON.stringify([menu.id]))

    const ctx = await core()
    const seen: StartupCheck[][] = []
    ctx.on('checks/changed', checks => {
      seen.push(checks)
    })
    await ctx.checks.run()
    const done = Object.fromEntries(ctx.checks.list().map(check => [check.id, check]))
    expect(done['team']?.detail).toBe('2 agents, 1 business and 1 project.')
    expect(done['work']).toMatchObject({ state: 'warn', detail: '1 task the app closed on went back to Backlog, ready to start again.' })
    expect(done['free']?.detail).toBe('None connected yet. Kilo Gateway works with no key.')
    expect(ctx.projects.task(menu.id)).toMatchObject({ status: 'Backlog', error: 'PerkOS Runtime closed while Scout was working on it. Start it again.' })
    expect(ctx.projects.task(drag.id)?.status).toBe('In progress')
    expect(seen.some(checks => checks.some(check => check.state === 'running'))).toBe(true)
    await ctx.fiber.dispose()
  })

  it('says which runtimes are ready and which need setting up', () => {
    expect(describeRuntimes([status('Claude Code', 'ready'), status('Codex', 'ready'), status('Grok', 'needs-setup')], 'none')).toEqual({ state: 'ok', detail: 'Claude Code and Codex are ready; Grok needs setting up.' })
    expect(describeRuntimes([status('Built-in model', 'needs-setup'), status('Ollama', 'unavailable')], 'none')).toEqual({ state: 'warn', detail: 'Built-in model needs setting up.' })
    expect(describeRuntimes([status('Ollama', 'unavailable')], 'Nothing installed.')).toEqual({ state: 'warn', detail: 'Nothing installed.' })
  })
})
