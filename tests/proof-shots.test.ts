import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { hasShotScript, readProofImages, runShots } from '../src/main/core/proof'
import { validProofImage } from '../src/shared/proof'
import { workPrompt } from '../src/main/core/work'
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
  expect(workPrompt(input)).not.toContain('shots.json')
  expect(workPrompt({ ...input, shots: true })).toContain('shots.json')
  expect(workPrompt({ ...input, shots: true })).toContain('Put each complete object on its own line')
  expect(workPrompt({ ...input, shots: true })).toContain('Put up to 8 shots for this task first, followed by any inherited entries you keep.')
  expect(workPrompt({ ...input, shots: true })).toContain('The app captures only the first 8 entries')
})

it('reads the tracked manifest with one complete shot per line', async () => {
  const text = await readFile('.perkos/proof/shots.json', 'utf8')
  const lines = text.trimEnd().split(/\r?\n/)
  expect(lines[0]).toBe('[')
  expect(lines.at(-1)).toBe(']')
  const entries = lines.slice(1, -1).map(line => JSON.parse(line.trim().replace(/,$/, '')))
  expect(entries).toEqual(JSON.parse(text))
  expect(entries.every(entry => typeof entry.size === 'string' && typeof entry.view === 'string')).toBe(true)
})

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
