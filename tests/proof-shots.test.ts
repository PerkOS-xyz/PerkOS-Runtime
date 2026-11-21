import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { captureWaitMs, hasShotScript, readProofImages, runShots } from '../src/main/core/proof'
import { validProofImage } from '../src/shared/proof'
import { reviewPrompt, workPrompt } from '../src/main/core/work'
import { taskSummary } from '../src/shared/review'
import { unionShotManifests } from '../src/main/core/proof-manifest'
import { readTask } from '../src/main/core/board'

const dirs: string[] = []
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'proof-shots-')); dirs.push(dir)
  await mkdir(join(dir, '.perkos/proof'), { recursive: true })
  return dir
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const png = Buffer.alloc(24)
png.write('89504e470d0a1a0a', 'hex'); png.write('IHDR', 12); png.writeUInt32BE(1280, 16); png.writeUInt32BE(800, 20)
const captureRun = { taskId: 'task', taskCode: 'TASK-1', attemptId: 'task:2', runNumber: 2, computer: 'studio' }

it('keeps the six Devices and Nodes proof shots in their original order', async () => {
  const manifest = await readFile(join(__dirname, '../.perkos/proof/shots.json'), 'utf8')
  expect(JSON.parse(manifest)).toEqual([
    { size: '1280x800', view: 'usage' },
    { size: '1280x800', view: 'health' },
    { size: '1280x800', view: 'logs' },
    { size: '1280x800', view: 'devices' },
    { size: '1280x800', view: 'nodes' },
    { size: '1440x960', view: 'nodes-map' },
  ])
})

async function captureFixture(alwaysFails: boolean) {
  const dir = await fixture()
  await mkdir(join(dir, 'out/renderer'), { recursive: true })
  await writeFile(join(dir, 'out/renderer/index.html'), '')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { shot: 'node shot.cjs' } }))
  await writeFile(join(dir, '.perkos/proof/shots.json'), JSON.stringify(
    ['settings', 'board'].map(view => ({ size: '1280x800', view })),
  ))
  await writeFile(join(dir, 'shot.cjs'), `
    const fs = require('node:fs')
    const view = process.argv[process.argv.indexOf('--view') + 1]
    const first = !fs.existsSync('attempts')
    fs.appendFileSync('attempts', view + '\\n')
    if (view === 'board') {
      console.error('Capture check: Renderer errors: Uncaught Error: Board failed')
      process.exit(1)
    }
    if (first || ${alwaysFails}) {
      console.error('Error: Render frame was disposed before WebFrameMain could be accessed')
      process.exit(1)
    }
    fs.writeFileSync(process.argv.at(-1), Buffer.from('${png.toString('hex')}', 'hex'))
  `)
  return dir
}

it('retries a disposed frame once after the other captures and records the retry load', async () => {
  const dir = await captureFixture(false)
  const retried = vi.fn()
  const proof = await runShots(dir, dir, captureRun, undefined, undefined, retried)
  expect(await readFile(join(dir, 'attempts'), 'utf8')).toBe('settings\nboard\nsettings\n')
  expect(proof.map(line => line.status)).toEqual(['passed', 'failed'])
  expect(validProofImage(proof[0]?.image)).toBe(true)
  expect(proof[1]?.note).toContain('Uncaught Error: Board failed')
  expect(retried).toHaveBeenCalledExactlyOnceWith({
    label: 'Screenshot 1', reason: 'Render frame disposed', loadavg: expect.any(Array),
    processors: expect.any(Number), waitMs: expect.any(Number), status: 'passed',
  })
})

it('persists the missing capture separately from the page error and names it for the reviewer', async () => {
  const dir = await captureFixture(true)
  const proof = await runShots(dir, dir, captureRun)
  expect(await readFile(join(dir, 'attempts'), 'utf8')).toBe('settings\nboard\nsettings\n')
  expect(proof.map(line => line.status)).toEqual(['skipped', 'failed'])
  const task = readTask('project', captureRun.taskId, { name: 'Capture', status: 'Review', proof })!
  expect(task.proof).toEqual(proof)
  expect(taskSummary(task)).toMatchObject({ failed: true, checks: '1 of 1 check failed', missingCaptures: '1 capture could not be taken' })
  expect(reviewPrompt(task, '+change')).toContain(JSON.stringify([
    { label: 'Screenshot 1', view: 'settings', size: '1280x800', reason: 'Render frame disposed' },
  ]))
})

it('increases the capture wait with load per processor up to two minutes', () => {
  expect(captureWaitMs(4, 4)).toBe(30_000)
  expect(captureWaitMs(6, 4)).toBe(75_000)
  expect(captureWaitMs(40, 4)).toBe(120_000)
})
it('builds before capture, retains failures, and stores deduplicated bytes outside proof', async () => {
  const dir = await fixture(), data = await fixture()
  await mkdir(join(dir, 'out/renderer'), { recursive: true })
  await writeFile(join(dir, 'out/renderer/index.html'), 'stale')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'node build.cjs', shot: 'node shot.cjs' } }))
  await writeFile(join(dir, 'build.cjs'), "require('fs').appendFileSync('out/renderer/index.html', '+rebuilt')")
  await writeFile(join(dir, 'shot.cjs'), `const fs=require('fs'); if(fs.readFileSync('out/renderer/index.html', 'utf8') !== 'stale+rebuilt') process.exit(2); const args=process.argv; fs.writeFileSync(args[args.indexOf('--out')+1], Buffer.from('${png.toString('hex')}', 'hex'))`)
  await writeFile(join(dir, '.perkos/proof/shots.json'), JSON.stringify([{ size: '1280x800', view: 'board', density: 'full' }, { size: 'bad', view: 'board' }, { size: '1280x800', view: 'board', chat: 'open', team: 'minimized', density: 'compact' }]))
  const proof = await runShots(dir, data, captureRun)
  expect(proof[2]?.command).toContain('--team minimized')
  expect(proof[2]?.command).toContain('--density compact')
  expect(proof[0]?.command).toContain('--density full')
  expect(proof.map(p => p.status)).toEqual(['passed', 'failed', 'passed'])
  expect(proof[2]).toMatchObject({
    at: expect.any(Number),
    capture: { ...captureRun, shot: { size: '1280x800', view: 'board', chat: 'open', team: 'minimized', density: 'compact' } },
  })
  expect(readTask('project', captureRun.taskId, { name: 'Capture', proof })?.proof).toEqual(proof)
  expect(validProofImage(proof[0]?.image)).toBe(true)
  expect(await readdir(join(data, 'proof-images'))).toEqual([proof[0]?.image?.name])
  expect(await readFile(join(data, 'proof-images', proof[0]!.image!.name))).toEqual(png)
  expect(JSON.stringify(proof)).not.toContain(png.toString('base64'))
})
it('rejects outside paths, malformed PNGs, excess dimensions, count and total bytes', async () => {
  const dir = await fixture(), outside = await fixture()
  await writeFile(join(outside, 'x.png'), png)
  await symlink(join(outside, 'x.png'), join(dir, 'escape.png'))
  await writeFile(join(dir, 'bad.png'), 'bad')
  const large = Buffer.from(png); large.writeUInt32BE(8193, 16)
  await writeFile(join(dir, 'large.png'), large)
  expect((await readProofImages(dir, ['escape.png', 'bad.png', 'large.png'], outside)).every(p => p.status === 'failed')).toBe(true)
  await expect(readProofImages(dir, Array(9).fill('bad.png'), outside)).rejects.toThrow('8')
  await writeFile(join(dir, 'huge.png'), Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]))
  expect((await readProofImages(dir, ['huge.png'], outside))[0]?.note).toContain('8 MiB')
})
it('ignores manifests without a shot script and gates agent instructions', async () => {
  const dir = await fixture()
  await writeFile(join(dir, '.perkos/proof/shots.json'), 'invalid')
  expect(await hasShotScript(dir)).toBe(false)
  expect(await runShots(dir, dir, captureRun)).toEqual([])
  const input = { project: { name: 'Test', goal: '' }, business: 'Test', task: { name: 'Test', prompt: '' }, agent: {} } as Parameters<typeof workPrompt>[0]
  expect(workPrompt(input)).not.toContain('.perkos/proof/shots/')
  expect(workPrompt({ ...input, shots: true })).toContain('.perkos/proof/shots/01-<task-code>.json')
  expect(workPrompt({ ...input, shots: true })).toContain('captures only the first 8 entries')
  expect(workPrompt({ ...input, shots: true })).toContain('Keep registry proof in 90-inherited-00-capture-registry.json')
  expect(workPrompt({ ...input, shots: true })).toContain('01-capture-registry.json is reserved')
})

it('reads separate capture groups in filename order with legacy compatibility', async () => {
  const dir = await fixture()
  const groups = join(dir, '.perkos/proof/shots')
  await mkdir(groups)
  await mkdir(join(dir, 'out/renderer'), { recursive: true })
  await writeFile(join(dir, 'out/renderer/index.html'), '')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { shot: 'exit 1' } }))
  const group = (view: string) => JSON.stringify([{ view, size: '1280x800' }])
  await writeFile(join(groups, '90-inherited.json'), group('inherited'))
  await writeFile(join(groups, '02-task-b.json'), group('second'))
  await writeFile(join(groups, '01-task-a.json'), group('first'))
  await writeFile(join(dir, '.perkos/proof/shots.json'), group('legacy'))
  const proof = await runShots(dir, dir, captureRun)
  expect(proof.map(line => line.capture?.shot.view)).toEqual(['first', 'second', 'legacy', 'inherited'])
})

it('rejects a group symlink that points outside the worktree', async () => {
  const dir = await fixture(), outside = await fixture()
  const groups = join(dir, '.perkos/proof/shots')
  await mkdir(groups)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { shot: 'exit 1' } }))
  await writeFile(join(outside, 'escape.json'), '[]')
  await symlink(join(outside, 'escape.json'), join(groups, 'escape.json'))
  const proof = await runShots(dir, dir, captureRun)
  expect(proof[0]?.note).toContain('escape.json must be inside the worktree')
})

it.each(['01-capture-registry.json', '90-inherited-00-capture-registry.json'])(
  'gives a new task all eight capture slots ahead of %s', async registry => {
    const dir = await fixture()
    const groups = join(dir, '.perkos/proof/shots')
    await mkdir(groups)
    await mkdir(join(dir, 'out/renderer'), { recursive: true })
    await writeFile(join(dir, 'out/renderer/index.html'), '')
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { shot: 'exit 1' } }))
    const entries = (prefix: string) => Array.from({ length: 8 }, (_, i) => ({ size: '1280x800', view: `${prefix}-${i}` }))
    await writeFile(join(groups, registry), JSON.stringify(entries('registry')))
    const current = entries('current')
    await writeFile(join(groups, '01-next-task.json'), JSON.stringify(current))
    const proof = await runShots(dir, dir, captureRun)
    expect(proof.map(line => line.capture?.shot.view)).toEqual(current.map(shot => shot.view))
  },
)

it('processes the first eight entries of a larger merged manifest', async () => {
  const dir = await fixture()
  await mkdir(join(dir, 'out/renderer'), { recursive: true })
  await writeFile(join(dir, 'out/renderer/index.html'), '')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { shot: 'exit 1' } }))
  const entries = Array.from({ length: 9 }, (_, i) => ({ view: `view-${i}` }))
  const manifest = unionShotManifests([JSON.stringify(entries.slice(0, 5)), JSON.stringify(entries.slice(4))])!
  expect(JSON.parse(manifest)).toEqual(entries)
  await writeFile(join(dir, '.perkos/proof/shots.json'), manifest)
  const proof = await runShots(dir, dir, captureRun)
  expect(proof.map(line => line.label)).toEqual(Array.from({ length: 8 }, (_, i) => `Screenshot ${i + 1}`))
  expect(proof.every(line => line.note?.includes('Invalid shot options'))).toBe(true)
})
