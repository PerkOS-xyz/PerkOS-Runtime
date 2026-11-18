// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { version } from '../package.json'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Nodes } from '../src/main/core/nodes'
import { Secrets } from '../src/main/core/secrets'
import { fileBox } from '../src/main/core/file-box'
import { createApi } from '../src/main/api'
import { buildApi } from '../src/shared/client'
import { forwardEvents } from '../src/main/events'
import { UserMenu } from '../src/renderer/src/settings/UserMenu'
import { AppShell } from '../src/renderer/src/AppShell'

it.each(['narrow', 'minimized'])('shows the short commit in the %s rail and follows simulated update events', async mode => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const full = '21843bd1234567890123456789012345678901234'
  const dataDir = mkdtempSync(join(tmpdir(), 'footer-version-'))
  const ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir })
  const build = { version: '21843bd', versionCommit: full, versionDate: '2026-11-11T12:00:00-05:00' }
  ctx.nodes.version = build
  const api = createApi(ctx, { local: true })
  // JSON serialization models the transport boundary, without flattening a fake self response.
  const wire = value => JSON.parse(JSON.stringify(value))
  window.perkos = buildApi(async (method, ...args) => wire(await api.handlers[method](...args)),
    callback => forwardEvents(ctx, event => callback(wire(event))))
  const copy = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(
      <AppShell railExpanded={false} railMinimized={mode === 'minimized'} onRailExpanded={() => {}}
        tab="nodes" onNavigate={() => {}} agentCount={0} projectCount={0} nodeCount={0} onlineNodeCount={0}
        userMenu={<UserMenu profile={{ name: 'Osx' }} active={false} onSettings={() => {}} onRunSetup={() => {}} />}>
        <main>Nodes</main>
      </AppShell>,
    ))
    expect(container.querySelector('.app').dataset.railExpanded).toBe('false')
    expect(container.querySelector('.app').dataset.railMinimized).toBe(mode === 'minimized' ? 'true' : undefined)
    expect(container.querySelector('.rail .user-version')).not.toBeNull()
    const button = container.querySelector('.user-version')
    expect(container.querySelector('.user-version-full').textContent).toBe(`v${version} · 21843bd`)
    expect(container.querySelector('.user-version-short').textContent).toBe('21843bd')
    expect(button.querySelector('.user-version-updating')).toBeNull()
    expect(button.title).toContain(full)
    expect(button.title).toContain('2026-11-11T12:00:00-05:00')
    await act(async () => button.click())
    expect(copy).toHaveBeenCalledWith('21843bd')
    act(() => { ctx.nodes.version = { ...build, updatingTo: 'abcdef012345' }; ctx.nodes.publishVersion() })
    expect(button.title).toContain(full)
    expect(button.title).toContain(build.versionDate)
    expect(container.querySelector('.user-version-full').textContent).toBe('Updating to abcdef0')
    expect(button.querySelector('.user-version-short').firstChild.textContent).toBe('21843bd')
    expect(button.querySelector('.user-version-updating').textContent).toBe('Updating')
    expect(button.getAttribute('aria-label')).toBe('Updating to abcdef0. Copy commit')
    await act(async () => button.click())
    expect(copy).toHaveBeenLastCalledWith('21843bd')
    // Clearing an update keeps the running build and removes the update label.
    act(() => { ctx.nodes.version = build; ctx.nodes.publishVersion() })
    expect(button.querySelector('.user-version-short').textContent).toBe('21843bd')
    expect(button.querySelector('.user-version-updating')).toBeNull()
    expect(button.getAttribute('aria-label')).toBe(`v${version} · 21843bd. Copy commit`)
    act(() => { ctx.nodes.version = { ...build, updatingTo: 'abcdef012345' }; ctx.nodes.publishVersion() })
    expect(button.querySelector('.user-version-updating').textContent).toBe('Updating')
    act(() => { ctx.nodes.version = { version: 'abcdef0', versionCommit: 'abcdef0123456789012345678901234567890123', versionDate: '2026-11-12T12:00:00Z' }; ctx.nodes.publishVersion() })
    expect(container.querySelector('.user-version-full').textContent).toBe(`v${version} · abcdef0`)
    expect(button.querySelector('.user-version-short').textContent).toBe('abcdef0')
    expect(button.querySelector('.user-version-updating')).toBeNull()
    expect(button.title).toContain(ctx.nodes.version.versionCommit)
    expect(button.title).toContain(ctx.nodes.version.versionDate)
    expect(button.title).not.toContain('Updating to')
  } finally {
    act(() => root.unmount())
    api.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
