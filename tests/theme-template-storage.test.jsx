import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { MAX_VALUE } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { readDesk } from '../src/shared/desks'
import deskFixture from '../docs/desks/theme-studio.json'
import { MAX_THEME_IMAGE_BYTES } from '../src/shared/theme-template-images'
import { prepareSavedTemplate } from '../src/renderer/src/theme'
import { sharedData } from './shared-data'

const palette = readFileSync('src/renderer/public/theme-palette.js', 'utf8').replace(/^export /gm, '')
const startup = readFileSync('src/renderer/public/theme-start.js', 'utf8').replace(/^import .*\n/, '')
const boot = `(() => { ${palette}\n${startup} })()`
const customKey = 'perkos.theme.custom'
const legacy = { version: 1, name: 'Legacy', scheme: 'dark', tokens: { '--text': '#ffffff' } }
const drawing = '<svg viewBox="0 0 2 2"><rect width="2" height="2" fill="#fff"/></svg>'
const padded = drawing + '<!--' + ' '.repeat(MAX_THEME_IMAGE_BYTES - drawing.length - 7) + '-->'
const logo = { mime: 'image/svg+xml', base64: Buffer.from(padded).toString('base64') }
const template = {
  version: 2, name: 'Studio', scheme: 'dark', logo, sparky: logo,
  colors: {
    background: '#111', surface: '#222', text: '#fff', primary: '#369',
    secondary: '#379', success: '#383', warning: '#970', danger: '#a33',
  },
  networkHeader: { name: 'Network', logo, notices: ['Attribution'], source: 'Source', terms: 'Terms', reviewedAt: '2026-11-23' },
}
const hash = createHash('sha256').update(padded).digest('hex')

function browser(saved) {
  const { window } = new JSDOM('<html></html>', { url: 'http://perkos.test', runScripts: 'outside-only' })
  window.matchMedia = () => ({ matches: true, addEventListener() {} })
  for (const [key, value] of Object.entries(saved ?? {})) window.localStorage.setItem(key, value)
  window.eval(boot)
  return window
}

it('saves a maximum-size image once for all its slots, restores it on startup, and keeps the previous save on quota failure', async () => {
  expect(Buffer.from(logo.base64, 'base64')).toHaveLength(128 * 1024)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close() {} }))
  const window = browser()
  let restarted
  try {
    const appearance = window.perkosTheme
    appearance.saveTheme(legacy)
    const legacyId = appearance.getPreference()
    await appearance.saveTheme(template, prepareSavedTemplate)
    const id = appearance.getPreference()
    expect(appearance.getActiveTemplate()).toEqual(template)
    const saved = window.localStorage.getItem(customKey)
    const library = JSON.parse(saved)
    expect(library.themes[id]).toMatchObject({ logo: hash, sparky: hash, networkHeader: { logo: hash } })
    expect(library.images).toEqual({ [hash]: logo })

    const quota = vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => {
      throw new window.DOMException('Full', 'QuotaExceededError')
    })
    await expect(appearance.saveTheme({ ...template, name: 'Replacement' }, prepareSavedTemplate)).rejects.toThrow('storage is unavailable or full')
    expect(appearance.getCustomTheme(id)).toEqual(template)
    expect(appearance.getActiveTemplate()).toEqual(template)
    expect(appearance.getPreference()).toBe(id)
    expect(window.localStorage.getItem(customKey)).toBe(saved)
    quota.mockRestore()

    restarted = browser({ [customKey]: saved })
    const fresh = restarted.perkosTheme
    expect(fresh.getPreference()).toBe(id)
    expect(fresh.getCustomTheme(legacyId)).toEqual(legacy)
    expect(fresh.getActiveTemplate()).toEqual(template)
    expect(restarted.document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('17, 17, 17')
    fresh.setProjectTheme({ ...template, name: 'Project', colors: { ...template.colors, background: '#181818' } }, false)
    expect(fresh.getActiveTemplate()).toMatchObject({ name: 'Project', logo })
    expect(restarted.document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('24, 24, 24')
    fresh.setUseProjectThemes(false)
    expect(fresh.getActiveTemplate()).toEqual(template)
    fresh.setUseProjectThemes(true)
    fresh.choose('high-contrast')
    expect(fresh.getActiveTemplate()).toBeUndefined()
    fresh.choose('system')
    fresh.chooseSystemTheme('dark', id)
    expect(fresh.getActiveTemplate()).toEqual(template)
    fresh.choose(legacyId)
    fresh.setProjectTheme(undefined, false)
    expect(restarted.document.documentElement.style.getPropertyValue('--text')).toBe('#ffffff')
    fresh.deleteTheme(id)
    expect(JSON.parse(restarted.localStorage.getItem(customKey)).images).toEqual({})
  } finally {
    restarted?.close()
    window.close()
    vi.unstubAllGlobals()
  }
})

it('persists project theme references and replicates the parts under the 64 KiB limit', async () => {
  const sourceDir = mkdtempSync(join(tmpdir(), 'perkos-theme-source-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'perkos-theme-peer-'))
  let source
  let peer
  async function open(dataDir) {
    const ctx = new Context()
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    return ctx
  }
  try {
    source = await open(sourceDir)
    const project = source.projects.create({ orgId: source.orgs.active(), name: 'Themed project' })
    const scope = `project:${project.id}`
    expect(source.projects.update(project.id, { theme: template }).theme).toEqual(template)
    const desk = readDesk({ ...deskFixture, theme: template })
    source.projects.setDesk(project.id, { id: desk.id, version: desk.version, name: desk.name, descriptor: desk }, [])
    const stored = source.oplog.get(scope, 'project', project.id, 'theme').theme
    expect(stored).toMatchObject({ logo: hash, sparky: hash, networkHeader: { logo: hash } })
    const ops = source.oplog.since(scope, {})
    const images = ops.filter(op => op.entity === 'theme-image')
    expect([...new Set(images.map(op => op.entityId))]).toEqual([hash])
    expect(images.filter(op => op.field.startsWith('part-'))).toHaveLength(4)
    expect(MAX_VALUE).toBe(64 * 1024)
    for (const op of images) expect(JSON.stringify(op.value).length).toBeLessThan(MAX_VALUE)

    const otherLogo = { ...logo, base64: Buffer.from(drawing).toString('base64') }
    const tooLarge = {
      ...template, logo: otherLogo, sparky: undefined,
      networkHeader: { ...template.networkHeader, logo: otherLogo, notices: ['a'.repeat(MAX_VALUE)] },
    }
    expect(() => source.projects.update(project.id, { theme: tooLarge })).toThrow('larger than 64 KB')
    expect(source.oplog.since(scope, {})).toEqual(ops)
    expect(source.projects.project(project.id).theme).toEqual(template)
    await source.fiber.dispose()
    source = await open(sourceDir)
    expect(source.projects.project(project.id).theme).toEqual(template)

    peer = await open(peerDir)
    peer.oplog.apply(scope, ops)
    expect(peer.projects.adopt(project)).toMatchObject({ theme: template, desk: { descriptor: desk } })
    const peerVector = peer.oplog.vector(scope)
    source.projects.update(project.id, { theme: legacy })
    peer.oplog.apply(scope, source.oplog.since(scope, peerVector))
    expect(peer.projects.project(project.id).theme).toEqual(legacy)
  } finally {
    await source?.fiber.dispose()
    await peer?.fiber.dispose()
    rmSync(sourceDir, { recursive: true, force: true })
    rmSync(peerDir, { recursive: true, force: true })
  }
})
