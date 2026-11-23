// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { LinkedBuilderLimit } from '../src/renderer/src/nodes/LinkedBuilderLimit'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { BuilderLimitSetting } from '../src/renderer/src/settings/BuilderLimitSetting'
import { MAX_BUILDER_LIMIT } from '../src/shared/contract'
import { sharedData } from './shared-data'

it('saves and reapplies 25, refuses 26, and still accepts Auto', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-builder-limit-'))
  const start = async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir })
    return ctx
  }
  const apiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => {} }
  let ctx = await start()
  try {
    const { handlers } = createApi(ctx, apiHost)
    const save = handlers['nodes.setBuilderLimit']!
    expect(save(25)).toBe(25)
    expect(ctx.work.builderSlots(20, 0)).toBe(25)
    expect(() => save(26)).toThrow('Choose Auto or 1 to 25 builder runs.')

    await ctx.fiber.dispose()
    ctx = await start()
    expect(ctx.work.getBuilderLimit()).toBe(25)
    expect(ctx.work.builderSlots(20, 0)).toBe(25)

    const { handlers: restarted } = createApi(ctx, apiHost)
    expect(restarted['nodes.setBuilderLimit']!('auto')).toBe('auto')
    expect(ctx.work.builderSlots(20, 0)).toBe(4)
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each([
  ['local', createElement(BuilderLimitSetting)],
  ['linked', createElement(LinkedBuilderLimit, {
    node: { id: 'studio', name: 'Studio', state: 'online', url: 'http://studio:3170', linkedAt: 0, queued: [], builderLimitEditable: true },
  })],
] as const)('offers Auto and 1 through 25 in the %s setting', async (_kind, setting) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', {
    nodes: {
      builderLimit: async () => 'auto',
      call: async () => ({ setting: 'auto' }),
    },
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(setting))
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
    expect(trigger.textContent).toBe('Auto')
    await act(async () => trigger.click())
    const options = [...container.querySelectorAll('[role="option"]')].map(option => option.textContent)
    expect(MAX_BUILDER_LIMIT).toBe(25)
    expect(options).toEqual(['Auto', ...Array.from({ length: MAX_BUILDER_LIMIT }, (_, index) => String(index + 1))])
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
