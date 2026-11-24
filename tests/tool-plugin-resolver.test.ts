import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { resolveDeskPlugins } from '../src/main/plugins/tool-plugins/resolver'
import { PLUGIN_CATALOGUE_SOURCE } from '../src/shared/plugin-api'

const manifest = await readFile(new URL('./fixtures/tool-plugins/plugin.json', import.meta.url), 'utf8')
const assetUrl = PLUGIN_CATALOGUE_SOURCE + '/releases/download/impeccable@0.1.0/plugin.zip'

interface ZipEntry {
  name: string
  content?: string
  mode?: number
  size?: number
  crc?: number
}

function zip(...entries: ZipEntry[]): Buffer<ArrayBuffer> {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const bytes = Buffer.from(entry.content ?? '')
    const compressed = deflateRawSync(bytes)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(entry.crc ?? crc32(bytes), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(entry.size ?? bytes.length, 22)
    header.writeUInt16LE(name.length, 26)
    local.push(header, name, compressed)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50)
    record.writeUInt16LE((3 << 8) | 20, 4)
    header.copy(record, 6, 4, 30)
    record.writeUInt32LE((entry.mode ?? 0o100644) * 65536, 38)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)
    offset += header.length + name.length + compressed.length
  }
  const footer = Buffer.alloc(22)
  footer.writeUInt32LE(0x06054b50)
  footer.writeUInt16LE(entries.length, 8)
  footer.writeUInt16LE(entries.length, 10)
  footer.writeUInt32LE(central.reduce((length, part) => length + part.length, 0), 12)
  footer.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, footer])
}

function lock(archive: Uint8Array): string {
  return JSON.stringify({
    source: PLUGIN_CATALOGUE_SOURCE,
    plugins: { impeccable: { version: '0.1.0', sha256: createHash('sha256').update(archive).digest('hex') } },
  })
}

const plugin = { name: 'plugin.json', content: manifest }
const archive = zip(plugin, { name: 'skills/impeccable-review/SKILL.md', content: 'Review skill' })
let dataDir: string

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'tool-plugin-resolver-')) })
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }) })

async function expectUnavailable(
  request: typeof fetch, reason: RegExp, lockJson = lock(archive),
): Promise<void> {
  const results = await resolveDeskPlugins(dataDir, lockJson, request)
  expect(results).toEqual([{ id: 'impeccable', version: '0.1.0', status: 'unavailable', reason: expect.stringMatching(reason) }])
  expect(await readdir(join(dataDir, 'plugin-cache', 'impeccable', '0.1.0'))).toEqual([])
}

test('two desks share one staged download, and a later desk can use the disk cache offline', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: 'https://release-assets.githubusercontent.com/asset' },
    }))
    .mockResolvedValueOnce(new Response(archive))
  const pin = lock(archive)
  const [first, second] = await Promise.all([
    resolveDeskPlugins(dataDir, pin, request),
    resolveDeskPlugins(dataDir, pin, request),
  ])
  const [result] = first
  expect(result?.status).toBe('available')
  if (result?.status !== 'available') throw new Error(JSON.stringify(result))
  expect(second).toEqual(first)
  expect(result.directory).toBe(join(dataDir, 'plugin-cache', 'impeccable', '0.1.0', result.sha256))
  expect(await readFile(join(result.directory, 'skills/impeccable-review/SKILL.md'), 'utf8')).toBe('Review skill')
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenNthCalledWith(1, assetUrl, expect.objectContaining({ redirect: 'manual' }))
  expect(String(request.mock.calls[1]?.[0])).toBe('https://release-assets.githubusercontent.com/asset')
  expect(await resolveDeskPlugins(dataDir, pin, request)).toEqual(first)
  expect(request).toHaveBeenCalledTimes(2)
})

test('rejects a moved tag that now downloads different bytes with the same manifest identity', async () => {
  const replacement = zip(plugin, { name: 'changed.txt', content: 'replacement' })
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(replacement))
  await expectUnavailable(request, /SHA-256 mismatch/)
  expect(request).toHaveBeenCalledWith(assetUrl, expect.anything())
  request.mockResolvedValueOnce(new Response(archive))
  expect(await resolveDeskPlugins(dataDir, lock(archive), request))
    .toEqual([expect.objectContaining({ status: 'available' })])
})

test('reports a missing asset', async () => {
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })),
    /plugin.zip asset is missing/)
})

test('rejects a digest mismatch before interpreting corrupt bytes', async () => {
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response('not a zip')), /SHA-256 mismatch/)
})

test('reports a corrupt archive even when its digest matches', async () => {
  const bytes = Buffer.from('not a zip')
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)), /Invalid plugin.zip/, lock(bytes))
})

test('rejects an oversized download', async () => {
  const response = new Response(archive, { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } })
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(response), /download size limit/)
})

test.each([
  { entry: { name: 'large.txt', size: 256 * 1024 * 1024 + 1 }, reason: /extraction size limit/ },
  { entry: { name: '../outside' }, reason: /relative path|archive path/i },
  { entry: { name: 'link', mode: 0o120777, content: '../outside' }, reason: /link or special file/ },
  { entry: { name: 'fifo', mode: 0o010644 }, reason: /link or special file/ },
  { entry: { name: 'bad-crc', content: 'payload', crc: 0 }, reason: /CRC mismatch/ },
  { entry: { name: 'PLUGIN.JSON' }, reason: /conflicting paths/ },
])('rejects unsafe or corrupt entries including $entry.name', async ({ entry, reason }) => {
  const bytes = zip(plugin, entry)
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)), reason, lock(bytes))
})

test('rejects a manifest for a different release even if the archive digest matches', async () => {
  const bytes = zip({ ...plugin, content: manifest.replace('0.1.0', '0.2.0') })
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)), /version does not match/, lock(bytes))
})

test('requires the exact root manifest name on every filesystem', async () => {
  const bytes = zip({ ...plugin, name: 'PLUGIN.JSON' })
  await expectUnavailable(vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)), /missing root plugin.json/, lock(bytes))
})

test('keeps two trusted digests for the same release in separate cache entries', async () => {
  const replacement = zip(plugin, { name: 'changed.txt', content: 'second pinned archive' })
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(archive))
    .mockResolvedValueOnce(new Response(replacement))
  const first = await resolveDeskPlugins(dataDir, lock(archive), request)
  const second = await resolveDeskPlugins(dataDir, lock(replacement), request)
  expect(first).toEqual([expect.objectContaining({ status: 'available' })])
  expect(second).toEqual([expect.objectContaining({ status: 'available' })])
  expect(first).not.toEqual(second)
  expect(await readdir(join(dataDir, 'plugin-cache', 'impeccable', '0.1.0'))).toHaveLength(2)
})

test('reports a legacy pin with no digest and skips the network', async () => {
  const request = vi.fn<typeof fetch>()
  expect(await resolveDeskPlugins(dataDir, JSON.stringify({
    source: PLUGIN_CATALOGUE_SOURCE, plugins: { impeccable: '0.1.0' },
  }), request)).toEqual([expect.objectContaining({ status: 'unavailable', reason: expect.stringMatching(/missing a SHA-256/) })])
  expect(await resolveDeskPlugins(dataDir, undefined, request)).toEqual([])
  expect(request).not.toHaveBeenCalled()
})
