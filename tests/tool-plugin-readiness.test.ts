import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { PluginReadiness } from '../src/main/plugins/tool-plugins/readiness'
import {
  parsePluginManifest, parsePluginsLock, PLUGIN_CATALOGUE_SOURCE, type Command, type PluginReview, type PluginReviews,
} from '../src/shared/plugin-api'
import sdk from './fixtures/tool-plugins/sdk-required-tools.json'

const folders: string[] = []
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const id = 'version-example'
const studio = { id: 'studio', name: 'Studio' }
const mini = { id: 'mini', name: 'Mini' }
const seat = { seat: 'editor', agentId: 'agent', agentName: 'Editor', runtime: 'codex' }
const sdkManifest = parsePluginManifest(JSON.stringify(sdk.cases[0]!.manifest))
const pin = { id, version: sdkManifest.version, sha256: 'a'.repeat(64) }

function rig(platform = 'darwin') {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-plugin-consent-'))
  folders.push(dataDir)
  let manifest = sdkManifest
  const lockFor = (sha256 = pin.sha256) => JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE, plugins: { [id]: { version: pin.version, sha256 } } })
  let lock = lockFor()
  let runningOn = studio.id
  const current = (node: string) => () => ({ lock, seats: node === runningOn ? [seat] : [] })
  const resolve = vi.fn(async (_dir: string, json?: string) => {
    const entry = parsePluginsLock(json!).plugins[id]
    if (!entry || typeof entry === 'string') throw new Error('Invalid test pin')
    return [{ status: 'available' as const, directory: dataDir, id, ...entry, manifest }]
  })
  const probe = vi.fn<(command: Command) => Promise<string>>().mockResolvedValue('example-tool 1.2.0\n')
  const open = () => new PluginReadiness(dataDir, resolve, probe, platform)
  const service = open()
  return {
    probe, service, current, open,
    review: (node = studio) => service.reviews('project', node, current(node.id)),
    act: (kind: 'approve' | 'decline' | 'recheck', token: string, node = studio) =>
      service.reviews('project', node, current(node.id), { kind, id, token }),
    changePin: () => { lock = lockFor('b'.repeat(64)) },
    moveTo: (node: string) => { runningOn = node },
    setManifest: (value: typeof manifest) => { manifest = value },
  }
}

function review(result: PluginReviews): Exclude<PluginReview, { status: 'unavailable' }> {
  const [plugin] = result.plugins
  if (!plugin || plugin.status === 'unavailable') throw new Error('Expected a review')
  return plugin
}

test('records decline without running the command, including after restart and recheck', async () => {
  const app = rig()
  const pending = review(await app.review())
  expect(pending).toMatchObject({ id, version: pin.version, sha256: pin.sha256, status: 'review',
    license: { name: 'MIT', policy: 'installed-by-person' }, grants: [{ ...seat, capabilities: ['example.version'] }],
    requirements: [{ probe: { executable: 'example-tool', args: ['--version'] } }] })
  expect(app.probe).not.toHaveBeenCalled()
  expect(review(await app.act('decline', pending.token)).status).toBe('declined')
  expect(review(await app.act('recheck', pending.token)).status).toBe('declined')
  expect(review(await app.open().reviews('project', studio, app.current(studio.id))).status).toBe('declined')
  expect(review(await app.open().reviews('different-project', studio, app.current(studio.id))).status).toBe('review')
  expect(app.probe).not.toHaveBeenCalled()
})

test('a missing manual tool can be installed and rechecked through failure, wrong version and restoration', async () => {
  const app = rig()
  const { token } = review(await app.review())
  app.probe.mockRejectedValueOnce(Object.assign(new Error('Missing'), { code: 'ENOENT' }))
  const missing = review(await app.act('approve', token))
  expect(missing).toMatchObject({ status: 'approved', requirements: [{
    expected: '>=1.2.0 <2.0.0', guidance: expect.stringContaining('Install Example Tool'),
    readiness: { status: 'missing', requirementId: 'example-tool', executionNodeId: studio.id },
  }] })
  app.probe.mockRejectedValueOnce(new Error('Probe failed'))
  expect(review(await app.act('recheck', token)).requirements[0]?.readiness).toMatchObject({ status: 'unavailable' })
  app.probe.mockResolvedValueOnce('example-tool 2.0.0\n')
  expect(review(await app.act('recheck', token)).requirements[0]?.readiness).toMatchObject({
    status: 'incompatible', detectedVersion: '2.0.0',
  })
  expect(review(await app.act('recheck', token)).status).toBe('ready')
  expect(app.probe).toHaveBeenLastCalledWith({ executable: 'example-tool', args: ['--version'] }, {})

  const gate = (agentId = seat.agentId) =>
    app.service.requireReady('project', studio, app.current(studio.id), pin, seat.seat, agentId, 'example.version')
  await expect(gate('other-agent')).rejects.toThrow('unavailable')
  app.probe.mockRejectedValueOnce(Object.assign(new Error('Removed'), { code: 'ENOENT' }))
  await expect(gate()).rejects.toThrow('unavailable')
  expect(review(await app.review()).requirements[0]?.readiness).toMatchObject({ status: 'missing' })
  await expect(gate()).resolves.toMatchObject({ release: pin })
})

test('moving the seat to another computer and changing only the digest both require fresh consent', async () => {
  const app = rig()
  const first = review(await app.review())
  expect(review(await app.act('approve', first.token)).status).toBe('ready')
  app.moveTo(mini.id)
  expect(review(await app.review()).status).toBe('blocked')
  const second = review(await app.review(mini))
  expect(second.status).toBe('review')
  await expect(app.act('approve', first.token, mini)).rejects.toThrow('review changed')
  expect(app.probe).toHaveBeenCalledTimes(1)
  expect(review(await app.act('approve', second.token, mini)).requirements[0]?.readiness)
    .toMatchObject({ status: 'ready', executionNodeId: mini.id })

  app.changePin()
  const replaced = review(await app.review(mini))
  expect(replaced).toMatchObject({ status: 'review', sha256: 'b'.repeat(64) })
  await expect(app.act('recheck', second.token, mini)).rejects.toThrow('review changed')
  expect(app.probe).toHaveBeenCalledTimes(2)
  expect(review(await app.act('approve', replaced.token, mini)).status).toBe('ready')
})

test('checks each prerequisite and blocks when the platform cannot verify one', async () => {
  const app = rig('darwin')
  app.setManifest({ ...sdkManifest, manifestVersion: '0.2', runtimeApi: '2.0.0', detect: undefined,
    prerequisites: [...sdkManifest.prerequisites!, { ...sdkManifest.prerequisites![0]!, id: 'helper', label: 'Helper',
      installInstructions: { linux: 'Install Helper on Linux.' } }] })
  const pending = review(await app.review())
  const checked = review(await app.act('approve', pending.token))
  expect(checked.status).toBe('approved')
  expect(checked.requirements.map(requirement => requirement.readiness?.status)).toEqual(['ready', 'unsupported'])
  expect(app.probe).toHaveBeenCalledTimes(1)
})

test('unsupported host API and disallowed license block even an explicit approval action', async () => {
  const app = rig()
  const { prerequisites: _prerequisites, manifestVersion: _manifestVersion, ...base } = sdkManifest
  app.setManifest({ ...base, runtimeApi: '^9.0.0', detect: {
    probe: { executable: 'example-tool', args: ['--version'] },
    versionPattern: 'example-tool (.+)', installInstructions: 'Install Example Tool.',
  } })
  const unsupported = review(await app.review())
  expect(unsupported.reason).toContain('Expected ^9.0.0')
  await expect(app.act('approve', unsupported.token)).rejects.toThrow('Unsupported Runtime API')
  app.setManifest({ ...sdkManifest, license: { name: 'Restricted', policy: 'not-allowed' } })
  const disallowed = review(await app.review())
  await expect(app.act('approve', disallowed.token)).rejects.toThrow('license policy')
  expect(app.probe).not.toHaveBeenCalled()
})
