import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Home } from '../src/main/core/home'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-home-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

const echo: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat() {
    yield { type: 'text', delta: 'On it.' }
  },
}

describe('home', () => {
  it('gathers what to pick up from every business, and draws the system around Sparky', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(echo))

    const home = ctx.orgs.active()
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const launch = ctx.projects.create({ orgId: home, name: 'Launch day' })
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id })
    ctx.projects.record(menu.id, { status: 'Review', result: 'Six drinks.' })
    const cafe = ctx.orgs.create('Two-Table Cafe')
    const barista = ctx.bots.create({ name: 'Barista', role: 'support', runtime: 'echo', model: '', instructions: '' })
    ctx.projects.create({ orgId: cafe.id, name: 'Menu board' })
    ctx.chats.send(barista.id, 'Hello')
    for (let i = 0; i < 100 && ctx.chats.history(barista.id).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5))

    const summary = await ctx.home.summary()
    expect(summary.review).toEqual([expect.objectContaining({ taskId: menu.id, orgId: home, agentId: scout.id })])
    expect(summary.projects.map(project => project.name).sort()).toEqual(['Launch day', 'Menu board'])
    expect(summary.projects.find(project => project.name === 'Launch day')).toMatchObject({ total: 1, review: 1, done: 0, agentIds: [scout.id] })
    expect(summary.agents.find(agent => agent.botId === scout.id)).toMatchObject({ backlog: 0, working: 0, review: 1, done: 0 })
    expect(summary.chats[0]).toMatchObject({ botId: barista.id, orgId: cafe.id, snippet: 'On it.', fromAgent: true })

    const { nodes, links } = summary.graph
    expect(nodes.find(node => node.type === 'sparky')).toBeDefined()
    expect(nodes.filter(node => node.type === 'business').map(node => node.label)).toEqual(['My business', 'Two-Table Cafe'])
    expect(links).toEqual(expect.arrayContaining([
      { source: 'sparky', target: `org:${cafe.id}`, kind: 'coordinates' },
      { source: `agent:${scout.id}`, target: `org:${home}`, kind: 'works for' },
      { source: `task:${menu.id}`, target: `agent:${scout.id}`, kind: 'assigned to' },
      { source: `agent:${scout.id}`, target: 'model:echo', kind: 'thinks with' },
    ]))
    for (const link of links) {
      expect(nodes.some(node => node.id === link.source)).toBe(true)
      expect(nodes.some(node => node.id === link.target)).toBe(true)
    }
    await ctx.fiber.dispose()
  })
})
