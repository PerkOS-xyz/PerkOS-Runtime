import { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { findCli } from '../src/main/core/cli'
import { Engine } from '../src/main/core/engine'
import { Orgs } from '../src/main/core/orgs'
import { projectMedia, saveMediaSettings } from '../src/main/core/project-media'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { buildReferences } from '../src/main/core/sparky-references'
import { Work } from '../src/main/core/work'
import { sparkyOf } from '../src/shared/setup'
import { sharedData, testCheckout } from './shared-data'

const ffmpeg = findCli('ffmpeg')
const ffprobe = findCli('ffprobe')

it('leaves media off by default and accepts only loopback image engines', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perkos-media-settings-'))
  try {
    expect(projectMedia(folder, folder, 'fixture').tool).toBeUndefined()
    expect(() => saveMediaSettings(folder, { image: 'local', render: 'off', origin: 'http://example.test:8080', model: 'm' })).toThrow('loopback')
    expect(() => saveMediaSettings(folder, { image: 'local', render: 'off', origin: 'http://127.0.0.1:8080/private', model: 'm' })).toThrow('loopback')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('does not treat the Runtime media tool as a project prerequisite', () => {
  expect(buildReferences('Call project_media and use source/frame.png.')).toEqual([{ kind: 'file', name: 'source/frame.png' }])
  expect(buildReferences('Import project_media from src/tools.ts.')).toEqual([
    { kind: 'export', name: 'project_media' }, { kind: 'file', name: 'src/tools.ts' },
  ])
})

it.skipIf(!ffmpeg || !ffprobe)('renders reviewable media from an agent task and reports the evidence in Sparky chat', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perkos-media-review-'))
  const dataDir = join(folder, 'data')
  const fixtureImage = join(folder, 'fixture.png')
  const ctx = new Context()
  const modelId = 'media-builder'
  const calls = [
    { action: 'generate', name: 'cover', prompt: 'Blue cover for the synthetic clip' },
    { action: 'render', name: 'clip', image: 'media/cover/image.png', audio: 'tone.wav', seconds: 2,
      captions: [{ start: 0, end: 1.5, text: 'Synthetic caption' }] },
  ]
  let callIndex = 0
  let imageRequest: unknown
  let turn: string
  const model = createServer(async (request, reply) => {
    const buffers: Buffer[] = []
    for await (const chunk of request) buffers.push(chunk)
    if (request.url === '/v1/images/generations') {
      imageRequest = JSON.parse(Buffer.concat(buffers).toString('utf8'))
      return reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{ b64_json: (await readFile(fixtureImage)).toString('base64') }],
      }))
    }
    if (request.url !== '/v1/chat/completions') return reply.writeHead(404).end()
    const args = calls[callIndex++]
    const chunk = (delta: object, finish_reason: string | null) => {
      reply.write('data: ' + JSON.stringify({ id: 'media-fixture-' + callIndex, object: 'chat.completion.chunk', created: 1, model: modelId,
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    }
    reply.setHeader('Content-Type', 'text/event-stream')
    if (args) chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + callIndex, type: 'function',
      function: { name: 'project_media', arguments: JSON.stringify(args) } }] }, null)
    else chunk({ role: 'assistant', content: 'Created the cover and rendered a short video with audio and a caption.' }, null)
    chunk({}, args ? 'tool_calls' : 'stop')
    reply.end('data: [DONE]\n\n')
  })
  try {
    execFileSync(ffmpeg!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=512x512', '-frames:v', '1', '-threads', '1', fixtureImage])
    await mkdir(dataDir)
    model.listen(0, '127.0.0.1')
    await once(model, 'listening')
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('No local fixture address.')
    const origin = 'http://127.0.0.1:' + address.port
    const runtime: BotRuntime = {
      id: modelId, accessLevels: ['ask'],
      async status() {
        return { id: modelId, label: 'Fixture', where: 'Here', local: true, routeClass: 'local',
          state: 'ready', detail: 'Ready', defaultModel: modelId, models: [modelId], actions: [] }
      },
      async *chat() { throw new Error('Expected the task tools engine.') },
      async route() {
        return { id: modelId, label: 'Fixture', routeClass: 'local', model: modelId,
          baseURL: origin + '/v1', apiKey: 'fixture', contextWindow: 12_288, maxTokens: 1500 }
      },
    }
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Engine, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
    await ctx.plugin(SparkyDesk, { dataDir })
    ctx.effect(() => ctx.runtimes.add(runtime))
    ctx.effect(() => ctx.runtimes.add({
      id: 'sparky-fixture',
      async status() {
        return { id: 'sparky-fixture', label: 'Fixture', where: 'Here', local: true, routeClass: 'local', state: 'ready',
          detail: 'Ready', defaultModel: 'm', models: ['m'], actions: [] }
      },
      async *chat() { yield { type: 'text', delta: turn } },
    }))
    ctx.bots.update(sparkyOf(ctx.bots.list())!.id, { runtime: 'sparky-fixture' })
    ctx.work.checkAgentAccess = () => {}
    const checkout = testCheckout(dataDir)
    execFileSync(ffmpeg!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', join(checkout, 'tone.wav')])
    execFileSync('git', ['add', 'tone.wav'], { cwd: checkout })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Add fixture audio'], { cwd: checkout })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Media review fixture' })
    ctx.projects.setFolder(project.id, checkout)
    ctx.projects.setReview(project.id, 'person')
    const bot = ctx.bots.create({ name: 'Media builder', role: 'builder', runtime: modelId, model: modelId, instructions: '' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Render a synthetic clip', agentId: bot.id,
      prompt: 'Use project_media to generate a cover and render a two-second clip with the provided WAV and a caption. Attach the result to Review.' })
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    const coordinator = createApi(ctx, { local: false, scope: 'coordinate', buildTasks: true, deviceId: 'fixture',
      pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const settings = { image: 'local', render: 'ffmpeg', origin, model: 'fixture-image-model' }
      expect(await api.handlers['media.save']!(settings)).toEqual(settings)
      await expect(async () => coordinator.handlers['media.save']!(settings)).rejects.toThrow('this computer')
      turn = 'I can start the task.\nPROPOSE: ' + JSON.stringify([{ kind: 'start', task: task.code }])
      const start = await coordinator.handlers['sparky.chat']!(project.id, `Inicia la tarea ${task.code}.`, 15) as { proposal: { id: string } }
      expect(start.proposal).toBeDefined()
      await coordinator.handlers['sparky.confirm']!(project.id, start.proposal.id, 'do')
      await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 30_000 }).toBe('Review')
      const reviewed = ctx.projects.task(task.id)
      expect(reviewed?.worktree).toBeTruthy()
      expect(imageRequest).toMatchObject({ model: 'fixture-image-model', response_format: 'b64_json' })
      const image = reviewed?.proof?.find(line => line.media?.mime === 'image/png')
      const video = reviewed?.proof?.find(line => line.media?.mime === 'video/mp4')
      expect(image).toMatchObject({ status: 'passed', media: { path: 'media/cover/image.png' } })
      expect(video).toMatchObject({ status: 'passed', media: { path: 'media/clip/video.mp4' } })
      if (!video?.media || !reviewed?.worktree) throw new Error('No recorded video.')
      if (!image?.media) throw new Error('No recorded image.')
      const cover = await api.handlers['tasks.media']!(task.id, image.media.path, image.media.hash) as { base64: string; recipe: string }
      expect(Buffer.from(cover.base64, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(JSON.parse(cover.recipe)).toMatchObject({ action: 'generate', engine: 'fixture-image-model' })
      const artifact = await api.handlers['tasks.media']!(task.id, video.media.path, video.media.hash) as { base64: string; captions: string; recipe: string }
      expect(artifact.captions).toContain('Synthetic caption')
      expect(JSON.parse(artifact.recipe)).toMatchObject({ action: 'render', image: 'media/cover/image.png', audio: 'tone.wav', seconds: 2 })
      expect(Buffer.from(artifact.base64, 'base64').toString('ascii', 4, 8)).toBe('ftyp')
      const tracks = execFileSync(ffprobe!, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', join(reviewed.worktree, video.media.path)], { encoding: 'utf8' })
      expect(tracks.trim().split(/\s+/).sort()).toEqual(['audio', 'subtitle', 'video'])
      turn = 'I checked the task.'
      const reply = await coordinator.handlers['sparky.chat']!(project.id, `¿Qué archivos multimedia quedaron en Review para ${task.code}?`, 15)
      expect(reply).toMatchObject({ text: expect.stringContaining('media/clip/video.mp4 · FFmpeg · Recipe media/clip/recipe.json') })
      expect(reply).toMatchObject({ text: expect.stringContaining('media/cover/image.png') })
      await expect(api.handlers['tasks.media']!(task.id, 'media/other/video.mp4', video.media.hash)).rejects.toThrow('unavailable')
      await writeFile(join(reviewed.worktree, video.media.recipe), '{}')
      await expect(api.handlers['tasks.media']!(task.id, video.media.path, video.media.hash)).rejects.toThrow('recipe changed')
    } finally { coordinator.dispose(); api.dispose() }
  } finally {
    model.close()
    model.closeAllConnections()
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}, 75_000)
