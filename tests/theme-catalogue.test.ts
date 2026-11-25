import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CATALOGUE_INTERVAL, readPublicCatalogue } from '../src/main/plugins/themes/catalogue-api'
import { ThemeCatalogue } from '../src/main/plugins/themes/catalogue'

const card = { id: 'studio', version: 3, name: 'Studio', scheme: 'dark' }
const theme = {
  name: card.name, scheme: card.scheme, version: 2,
  colors: {
    background: '#111', surface: '#222', text: '#fff', primary: '#369',
    secondary: '#379', success: '#383', warning: '#970', danger: '#a33',
  },
}
const published = { id: card.id, version: card.version, theme }
const listing = (themes: unknown[]) => Response.json({ ok: true, format: 1, themes })
const detail = (template: unknown) => Response.json({ ok: true, template })
const root = 'https://api.perkos.xyz/theme-templates'
const detailUrl = root + '/studio?version=3'

describe('published theme catalogue', () => {
  let catalogue: ThemeCatalogue | undefined
  const journal = vi.fn()
  const server = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-23T12:00:00Z'))
    server.mockReset()
    journal.mockReset()
  })

  afterEach(() => {
    catalogue?.dispose()
    catalogue = undefined
    vi.useRealTimers()
  })

  it('starts on first use, skips malformed entries and refreshes every five minutes', async () => {
    server.mockResolvedValueOnce(listing([null, card, { ...card, id: 'broken' }]))
      .mockResolvedValueOnce(detail(published))
      .mockResolvedValueOnce(detail({ ...published, id: 'broken', theme: { version: 99 } }))
      .mockResolvedValueOnce(listing([]))
    catalogue = new ThemeCatalogue(undefined, server, journal)
    expect(server).not.toHaveBeenCalled()
    const first = catalogue.list()
    const concurrent = catalogue.list()
    await expect(first).resolves.toEqual({ themes: [published] })
    await expect(concurrent).resolves.toEqual({ themes: [published] })
    expect(server.mock.calls.map(([url]) => url)).toEqual([root, detailUrl, root + '/broken?version=3'])
    for (const [, options] of server.mock.calls) {
      expect(options).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) })
      expect(options?.headers).toBeUndefined()
    }
    expect(journal).toHaveBeenCalledWith('themes.rejected', expect.objectContaining({ id: 'broken' }))
    await vi.advanceTimersByTimeAsync(CATALOGUE_INTERVAL - 1)
    expect(server).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await expect(catalogue.list()).resolves.toEqual({ themes: [] })
    expect(server).toHaveBeenCalledTimes(4)
  })

  it('keeps the last good set and honors Retry-After before trying again', async () => {
    const readAt = Date.now()
    server.mockResolvedValueOnce(listing([card])).mockResolvedValueOnce(detail(published))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '600' } }))
      .mockResolvedValueOnce(listing([]))
    catalogue = new ThemeCatalogue(undefined, server, journal)
    await catalogue.list()
    await vi.advanceTimersByTimeAsync(CATALOGUE_INTERVAL)
    await expect(catalogue.list()).resolves.toEqual({ themes: [published], offlineSince: readAt })
    await vi.advanceTimersByTimeAsync(599_999)
    expect(server).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await expect(catalogue.list()).resolves.toEqual({ themes: [] })
  })

  it('relists once after a missing revision and rejects a mismatched revision', async () => {
    server.mockResolvedValueOnce(listing([card])).mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(listing([{ ...card, version: 4 }])).mockResolvedValueOnce(detail(published))
    await expect(readPublicCatalogue(server, new AbortController().signal, journal)).rejects.toThrow('does not match')
    expect(server.mock.calls.map(([url]) => url)).toEqual([root, detailUrl, root, root + '/studio?version=4'])
  })

  it('keeps the cached revision after restart if the API returns a different revision with a malformed theme', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-theme-catalogue-'))
    try {
      const readAt = Date.now()
      server.mockResolvedValueOnce(listing([card])).mockResolvedValueOnce(detail(published))
        .mockResolvedValueOnce(listing([{ ...card, version: 4 }]))
        .mockResolvedValueOnce(detail({ ...published, theme: null }))
      catalogue = new ThemeCatalogue(dataDir, server, journal)
      await expect(catalogue.list()).resolves.toEqual({ themes: [published] })
      catalogue.dispose()
      catalogue = new ThemeCatalogue(dataDir, server, journal)
      await expect(catalogue.list()).resolves.toEqual({ themes: [published], offlineSince: readAt })
      expect(server.mock.calls.map(([url]) => url)).toEqual([root, detailUrl, root, root + '/studio?version=4'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('bounds the listing body and count before requesting details', async () => {
    server.mockResolvedValueOnce(new Response(' '.repeat(64 * 1024 + 1)))
      .mockResolvedValueOnce(listing(Array.from({ length: 65 }, () => card)))
    const signal = new AbortController().signal
    await expect(readPublicCatalogue(server, signal, journal)).rejects.toThrow('too large')
    await expect(readPublicCatalogue(server, signal, journal)).rejects.toThrow('oversized theme listing')
    expect(server).toHaveBeenCalledTimes(2)
  })

  it('reads the public endpoints over HTTP and refuses a redirect', async () => {
    vi.useRealTimers()
    const paths: Array<string | undefined> = []
    let redirect = false
    const http = createServer((request, response) => {
      paths.push(request.url)
      if (redirect) {
        response.writeHead(302, { Location: '/redirected' }).end()
        return
      }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(request.url === '/theme-templates'
        ? { ok: true, format: 1, themes: [card] }
        : { ok: true, template: published }))
    })
    try {
      await once(http.listen(0, '127.0.0.1'), 'listening')
      const address = http.address()
      if (!address || typeof address === 'string') throw new Error('Expected a loopback port.')
      const fetchLocal: typeof fetch = (input, options) => {
        const url = new URL(String(input))
        return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, options)
      }
      const signal = new AbortController().signal
      await expect(readPublicCatalogue(fetchLocal, signal, journal)).resolves.toEqual([published])
      redirect = true
      await expect(readPublicCatalogue(fetchLocal, signal, journal)).rejects.toThrow()
      expect(paths).toEqual(['/theme-templates', '/theme-templates/studio?version=3', '/theme-templates'])
    } finally {
      await new Promise<void>(resolve => http.close(() => resolve()))
    }
  })
})
