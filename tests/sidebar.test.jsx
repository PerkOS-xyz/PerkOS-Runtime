// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { RailProjects } from '../src/renderer/src/work/RailProjects'
import { AppShell } from '../src/renderer/src/AppShell'
import { UserMenu } from '../src/renderer/src/settings/UserMenu'
import { MENU_NAME } from '../src/main/menu'

const css = readFileSync('src/renderer/src/styles.css', 'utf8')
const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
// Resolve the final declarations for a selector, including later overrides.
function declarations(selector) {
  const result = {}
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!rule[1].trim().split(/,\s*/).includes(selector)) continue
    for (const declaration of rule[2].split(';')) {
      const [key, ...value] = declaration.split(':')
      if (value.length) result[key.trim()] = value.join(':').trim()
    }
  }
  return result
}
it('keeps the narrow rail at 60px and expands over the content', () => {
  const narrow = css.slice(css.indexOf('@media (720px < width < 1100px)'))
  expect(narrow).toMatch(/\.app\s*\{[^}]*grid-template-columns:\s*60px minmax\(0, 1fr\)/)
  expect(declarations(".app[data-rail-expanded='false'] .user-version-short").display).toBe('block')
  expect(declarations(".app[data-rail-expanded='false'] .user-version-full").display).toBe('none')
  expect(declarations('.user-version-updating').display).toBe('block')
  expect(declarations(".app[data-rail-expanded='true'] > .rail")).toMatchObject({ position: 'absolute', width: '240px' })
  expect(declarations('.app > .frame')['grid-column']).toBe('2')
  expect(declarations('.app').position).toBe('relative')
  // The name keeps the whole row; the computer chips stay under it, with their versions.
  expect(declarations('.rail-project-head')['grid-template-columns']).toBe('12px 10px minmax(0, 1fr)')
  expect(declarations('.rail-project-chips')['grid-row']).toBeUndefined()
  const shell = readFileSync('src/renderer/src/AppShell.tsx', 'utf8')
  expect(shell).toContain('onRailExpanded(!railExpanded)')
  expect(app).toContain("event.key === 'Escape'")
  expect(shell).toContain('title={`${label} (${SHORTCUT}${key})`}')
})
it('keeps sidebar labels on one line with ellipsis, including empty folder paths', () => {
  for (const selector of ['.rail-tab > span:not(.rail-count)', '.rail-project-body > .rail-tab', '.rail-group-label', '.rail-group-label > span', '.user-name', '.user-meta', '.rail-project-name', '.rail-folder-where', '.rail-folder-path', ".rail-folder-path[data-none='true']", '.rail-thread-title', '.rail-project-empty', '.rail-project-adopt-head', '.rail-adopt-link span', '.rail-thread-more', '.rail-project-error']) {
    // The empty path inherits clipping from .rail-folder-path.
    const inherited = selector.includes('[data-none') ? declarations('.rail-folder-path') : {}
    expect({ ...inherited, ...declarations(selector) }, selector).toMatchObject({ 'white-space': 'nowrap', overflow: 'hidden', 'text-overflow': 'ellipsis' })
  }
})
it('gives the open project a visible rail icon and every sidebar button a tooltip', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.perkos = { nodes: { self: vi.fn().mockResolvedValue({}) }, onEvent: () => () => {}, folders: { info: vi.fn().mockResolvedValue({}) } }
  const container = document.createElement('div')
  const root = createRoot(container)
  const project = { projectId: 'p', orgId: 'o', name: 'A long project name', nodes: [{ name: 'This computer', short: 'Here', state: 'idle' }], threads: [{chatId: 't', title: 'Long thread title', state: 'idle', nodeName: 'This computer'}], waiting: 0, working: 0 }
  try {
    await act(async () => root.render(<><RailProjects projects={[project]} orgs={[]} nodes={[{id: 'remote', name: 'Another workstation', state: 'online'}]} openProjectId="p" onAllProjects={() => {}} onBoard={() => {}} /><UserMenu profile={{ name: 'A long profile name' }} onSettings={() => {}} onRunSetup={() => {}} /></>))
    expect(container.querySelector('.rail-project-icon')).not.toBeNull()
    expect(container.querySelector('.rail-thread').title).toContain('Long thread title')
    expect(container.querySelector('.rail-adopt-link').title).toContain('Another workstation')
    for (const button of container.querySelectorAll('button')) expect(button.title).not.toBe('')
    expect(container.querySelector('.rail-project-name').title).toBe(project.name)
    expect(container.querySelector('.rail-folder-path').textContent).toBe('Choose its folder to receive tasks')
  } finally { act(() => root.unmount()) }
})

it('renders the shared shell and delegates sidebar and navigation changes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  const root = createRoot(host)
  const onRailExpanded = vi.fn()
  const onNavigate = vi.fn()
  const props = { onRailExpanded, onNavigate, tab: 'projects', activeOrg: undefined, agentCount: 3, projectCount: 1, nodeCount: 2, onlineNodeCount: 1 }
  try {
    await act(async () => root.render(<AppShell {...props} railExpanded={false}><main>Board</main></AppShell>))
    expect(host.querySelector('.app').dataset.railExpanded).toBe('false')
    expect(host.querySelector('.frame > main').textContent).toBe('Board')
    // The PerkOS mark is the first thing in the sidebar, so it sits at the top left; the rail of icons keeps it.
    expect(host.querySelector('.rail').firstElementChild.firstElementChild.className).toBe('wordmark')
    // The rail uses the logo and the window title uses the application name.
    expect(host.querySelector('.wordmark').textContent).toBe('')
    expect(host.querySelector('.wordmark img').alt).toBe('PerkOS')
    expect(MENU_NAME).toBe('PerkOS')
    expect(readFileSync('src/main/index.ts', 'utf8')).toContain('title: MENU_NAME')
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).not.toMatch(/data-rail-expanded='false'\] \.rail :is\(\.wordmark/)
    await act(async () => host.querySelector('.rail-toggle').click())
    expect(onRailExpanded).toHaveBeenLastCalledWith(true)
    await act(async () => host.querySelector('.wordmark').click())
    expect(onNavigate).toHaveBeenLastCalledWith('home')
    await act(async () => root.render(<AppShell {...props} railExpanded><main>Board</main></AppShell>))
    expect(host.querySelector('.app').dataset.railExpanded).toBe('true')
    expect(host.querySelector('.rail-toggle').getAttribute('aria-expanded')).toBe('true')
    await act(async () => host.querySelector('.rail-backdrop').click())
    expect(onRailExpanded).toHaveBeenLastCalledWith(false)
    // A project waits for the person: Projects carries the one sign of it, from anywhere in the app.
    expect(host.querySelector('.rail-waiting')).toBeNull()
    await act(async () => root.render(<AppShell {...props} railExpanded={false} projectsWaiting={2}><main>Board</main></AppShell>))
    const tabs = [...host.querySelectorAll('.rail-tab')]
    expect(tabs.find(each => each.textContent.includes('Projects')).querySelector('.rail-waiting').getAttribute('aria-label')).toBe('2 projects wait for you')
    expect(tabs.filter(each => each.querySelector('.rail-waiting'))).toHaveLength(1)
    await act(async () => root.render(<AppShell {...props} railExpanded={false}><main>Board</main></AppShell>))
    // A wide window folds the sidebar into the rail of icons and opens it again; where it cannot, there is no button.
    expect(host.querySelector('.rail-minimize')).toBeNull()
    const onRailMinimized = vi.fn()
    await act(async () => root.render(<AppShell {...props} railExpanded={false} onRailMinimized={onRailMinimized}><main>Board</main></AppShell>))
    expect(host.querySelector('.app').dataset.railMinimized).toBeUndefined()
    expect(host.querySelector('.rail-minimize').getAttribute('aria-label')).toBe('Minimize the sidebar')
    await act(async () => host.querySelector('.rail-minimize').click())
    expect(onRailMinimized).toHaveBeenLastCalledWith(true)
    await act(async () => root.render(<AppShell {...props} railExpanded={false} railMinimized onRailMinimized={onRailMinimized}><main>Board</main></AppShell>))
    expect(host.querySelector('.app').dataset.railMinimized).toBe('true')
    expect(host.querySelector('.rail-minimize').getAttribute('aria-label')).toBe('Show the sidebar')
    expect(host.querySelector('.rail-minimize').getAttribute('aria-expanded')).toBe('false')
    await act(async () => host.querySelector('.rail-minimize').click())
    expect(onRailMinimized).toHaveBeenLastCalledWith(false)
    // Folded, it is the same rail of icons, with the mark still at its top.
    expect(css).toMatch(/\.app\[data-rail-minimized='true'\] \{ grid-template-columns: 60px minmax\(0, 1fr\); \}/)
    expect(css).toMatch(/\.app\[data-rail-minimized='true'\] \.rail \.wordmark \{ display: flex;/)
    expect(css).not.toMatch(/data-rail-minimized='true'\] \.rail :is\(\.wordmark/)
    // Folded, the build shows as the short commit, the user menu opens over what lies beside the rail, and the rail
    // itself stays under a dialog's backdrop.
    expect(css).toContain(".app[data-rail-minimized='true'] .user-version-short { display: block; }")
    expect(css).toContain(".app[data-rail-minimized='true'] .user-version-full { display: none; }")
    expect(css).toContain(".app[data-rail-minimized='true'] .user-pop { z-index: 11; }")
    expect(css).not.toMatch(/data-rail-minimized='true'\] > \.rail \{[^}]*z-index/)
    // On Home the notes keep their own buttons clear of the corner the fold button takes.
    expect(css).toContain('.home-map .kn { padding-top: 52px; }')
  } finally { await act(async () => root.unmount()) }
})
