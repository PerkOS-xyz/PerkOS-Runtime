import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, rm, writeFile } from 'node:fs/promises'
import { request, type IncomingMessage } from 'node:http'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import type { MediaSettings, TaskMedia, TaskProof } from '../../shared/contract'
import { MEDIA_IMAGE_LIMIT, MEDIA_VIDEO_LIMIT, PROJECT_MEDIA_TOOL } from '../../shared/proof'
import { findCli } from './cli'
import { field } from './json'
import { storeProofImage } from './proof'
import { reviewedTree } from './reviewer-merge'
import { makeTemp, removeRunTemp } from './run-temp'
import { readJson, writeJson } from './store'

const run = promisify(execFile)
const captionLimit = 16 * 1024
const defaultSettings: MediaSettings = { image: 'off', render: 'off', origin: '', model: '' }
const settingsPath = (dataDir: string): string => join(dataDir, 'project-media.json')
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function shortText(value: unknown, name: string, limit: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > limit) throw new Error(`Enter ${name} up to ${limit} characters.`)
  return value.trim()
}

function imageOrigin(value: unknown): string {
  const input = shortText(value, 'a local image service address', 120)
  const url = URL.parse(input)
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.port === '' || url.origin !== input) throw new Error('Use a loopback origin, such as http://127.0.0.1:8080.')
  return url.origin
}

function parseMediaSettings(value: unknown): MediaSettings {
  const image = field(value, 'image')
  const render = field(value, 'render')
  if ((image !== 'off' && image !== 'local') || (render !== 'off' && render !== 'ffmpeg')) throw new Error('Choose a supported media engine.')
  const origin = image === 'local' ? imageOrigin(field(value, 'origin')) : ''
  const model = image === 'local' ? shortText(field(value, 'model'), 'a model name', 120) : ''
  return { image, render, origin, model }
}

export function saveMediaSettings(dataDir: string, value: unknown): MediaSettings {
  const settings = parseMediaSettings(value)
  if (settings.render === 'ffmpeg' && (!findCli('ffmpeg') || !findCli('ffprobe'))) throw new Error('Install FFmpeg and ffprobe on this computer before enabling the renderer.')
  writeJson(settingsPath(dataDir), settings)
  return settings
}

export function mediaSettings(dataDir: string): MediaSettings {
  try { return parseMediaSettings(readJson(settingsPath(dataDir), defaultSettings)) }
  catch { return defaultSettings }
}

async function localFile(folder: string, path: string, limit: number): Promise<Buffer> {
  if (isAbsolute(path) || path.includes('\\') || path.includes(':') || path.split('/').some(part => part === '' || part.startsWith('.'))) {
    throw new Error('Choose a file inside this task’s work folder.')
  }
  const root = await realpath(folder)
  const file = join(root, path)
  const actual = await realpath(file)
  const fromRoot = relative(root, actual)
  if (actual !== file || isAbsolute(fromRoot) || fromRoot.startsWith('..' + sep)) throw new Error('Media files must be regular files inside the work folder.')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error('A media file is empty or exceeds the supported size.')
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) throw new Error('A media file changed while it was being read.')
    return bytes.subarray(0, bytesRead)
  } finally { await handle.close() }
}

export async function readTaskMedia(folder: string, media: TaskMedia): Promise<{ base64: string; recipe: string; captions?: string }> {
  if (!/^media\/[a-z0-9-]{1,48}\/(image\.png|video\.mp4)$/.test(media.path)) throw new Error('Invalid media proof path.')
  const bytes = await localFile(folder, media.path, media.mime === 'image/png' ? MEDIA_IMAGE_LIMIT : MEDIA_VIDEO_LIMIT)
  if (bytes.length !== media.bytes || sha256(bytes) !== media.hash) throw new Error('The media changed after it was recorded in Review.')
  const captions = media.captionsHash === undefined ? undefined
    : await localFile(folder, media.path.replace(/video\.mp4$/, 'captions.vtt'), captionLimit)
  if (captions !== undefined && sha256(captions) !== media.captionsHash) throw new Error('The captions changed after the render was recorded.')
  const recipe = await localFile(folder, media.path.replace(/(?:image\.png|video\.mp4)$/, 'recipe.json'), captionLimit)
  if (sha256(recipe) !== media.recipeHash) throw new Error('The media recipe changed after it was recorded.')
  return { base64: bytes.toString('base64'), recipe: recipe.toString('utf8'), ...(captions === undefined ? {} : { captions: captions.toString('utf8') }) }
}

async function imageFromLocal(settings: MediaSettings, prompt: string, signal: AbortSignal): Promise<Buffer> {
  const body = JSON.stringify({ model: settings.model, prompt, size: '512x512', n: 1, response_format: 'b64_json' })
  const url = new URL('/v1/images/generations', imageOrigin(settings.origin))
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const outbound = request(url, {
      method: 'POST', agent: false, signal, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, resolve)
    outbound.once('error', reject)
    outbound.end(body)
  })
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error(`The local image service returned HTTP ${response.statusCode}.`)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > 12 * 1024 * 1024) throw new Error('The image service response exceeds 12 MiB.')
    chunks.push(chunk)
  }
  const data = field(JSON.parse(Buffer.concat(chunks).toString('utf8')), 'data')
  const image = Array.isArray(data) ? field(data[0], 'b64_json') : undefined
  if (typeof image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new Error('The local service must return a base64 PNG.')
  return Buffer.from(image, 'base64')
}

type Cue = { start: number; end: number; text: string }
const timestamp = (seconds: number): string => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23)
function captions(value: unknown, duration: number): Cue[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) throw new Error('Provide at most 20 captions.')
  let last = 0
  return value.map(item => {
    const { start, end } = { start: field(item, 'start'), end: field(item, 'end') }
    const text = shortText(field(item, 'text'), 'caption text', 180)
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)
      || start < last || end - start < 0.1 || end > duration || /[<>\r\n]|-->/.test(text)) {
      throw new Error('Use ordered, nonoverlapping captions inside the clip with plain text.')
    }
    last = end
    return { start, end, text }
  })
}

async function renderVideo(still: Buffer, sound: Buffer | undefined, cues: Cue[], duration: number, signal: AbortSignal) {
  const ffmpeg = findCli('ffmpeg')
  const ffprobe = findCli('ffprobe')
  if (!ffmpeg || !ffprobe) throw new Error('Install FFmpeg and ffprobe on this computer.')
  const scratch = await makeTemp('perkos-media-')
  const vtt = cues.length ? 'WEBVTT\n\n' + cues.map(cue => `${timestamp(cue.start)} --> ${timestamp(cue.end)}\n${cue.text}\n`).join('\n') : undefined
  const options = { cwd: scratch, signal, timeout: 90_000, maxBuffer: 64 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C' } }
  try {
    await writeFile(join(scratch, 'still.png'), still)
    if (sound) await writeFile(join(scratch, 'sound.wav'), sound)
    if (vtt) await writeFile(join(scratch, 'captions.vtt'), vtt)
    const output = 'video.mp4'
    await run(ffmpeg, [
      '-nostdin', '-v', 'error', '-filter_threads', '1', '-threads', '2',
      '-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none', '-loop', '1', '-framerate', '24', '-i', 'still.png',
      ...(sound ? ['-protocol_whitelist', 'file', '-f', 'wav', '-i', 'sound.wav'] : []),
      ...(vtt ? ['-protocol_whitelist', 'file', '-f', 'webvtt', '-i', 'captions.vtt'] : []),
      '-map', '0:v:0', ...(sound ? ['-map', '1:a:0', '-af', 'apad', '-c:a', 'aac', '-b:a', '96k'] : []),
      ...(vtt ? ['-map', `${sound ? 2 : 1}:s:0`, '-c:s', 'mov_text'] : []),
      '-vf', 'scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2',
      '-c:v', 'libx264', '-threads', '2', '-preset', 'fast', '-maxrate', '1050k', '-bufsize', '2100k',
      '-pix_fmt', 'yuv420p', '-map_metadata', '-1', '-movflags', '+faststart', '-t', String(duration), output,
    ], options)
    const { stdout } = await run(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output], options)
    const streams = new Set(stdout.trim().split(/\s+/))
    if (!streams.has('video') || (sound && !streams.has('audio')) || (vtt && !streams.has('subtitle'))) throw new Error('The render is missing a requested stream.')
    return { bytes: await localFile(scratch, output, MEDIA_VIDEO_LIMIT), vtt }
  } finally { await removeRunTemp(scratch) }
}

export function projectMedia(folder: string, dataDir: string, node: string) {
  const recorded: Array<TaskProof & { media: TaskMedia }> = []
  const failures = new Map<string, TaskProof>()
  let active = false
  const settings = mediaSettings(dataDir)
  const available = [...(settings.image === 'local' ? ['generate'] : []), ...(settings.render === 'ffmpeg' ? ['render'] : [])]
  const tool: ToolDefinition | undefined = available.length === 0 ? undefined : {
    name: PROJECT_MEDIA_TOOL,
    description: 'Create media in this task worktree and attach it to Review. Generate creates a PNG from prompt. Render creates an MP4 from a project-relative PNG, optional project-relative WAV and optional timed captions. A recipe preserves the inputs. Use a new lowercase name per output.',
    parameters: { type: 'object', required: ['action', 'name'], additionalProperties: false, properties: {
      action: { type: 'string', enum: available }, name: { type: 'string', pattern: '^[a-z0-9-]{1,48}$' },
      prompt: { type: 'string' }, image: { type: 'string' }, audio: { type: 'string' }, seconds: { type: 'integer', minimum: 1, maximum: 30 },
      captions: { type: 'array', items: { type: 'object', required: ['start', 'end', 'text'], additionalProperties: false,
        properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string' } },
      } },
    } },
    output: { schema: { type: 'string' }, render: (_input, value) => [{ type: 'text', text: String(value) }] },
    timeoutMs: 120_000,
    async execute(input, call) {
      const action = field(input, 'action')
      const name = shortText(field(input, 'name'), 'a media name', 48)
      if (typeof action !== 'string' || !available.includes(action)) throw new Error('Enable that media engine in Settings on this computer.')
      if (!/^[a-z0-9-]{1,48}$/.test(name)) throw new Error('Use lowercase letters, digits and hyphens for the media name.')
      if (active || recorded.length >= 4) throw new Error('Run one media job at a time, up to four outputs per attempt.')
      active = true
      try {
        const png = action === 'generate'
        const prompt = png ? shortText(field(input, 'prompt'), 'an image prompt', 3000) : undefined
        const image = png ? undefined : shortText(field(input, 'image'), 'a project PNG path', 512)
        const audioInput = field(input, 'audio')
        const audio = png || audioInput === undefined ? undefined : shortText(audioInput, 'a project WAV path', 512)
        const duration = png ? 1 : field(input, 'seconds') ?? 5
        if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 30) throw new Error('Choose a duration of 1 to 30 seconds.')
        if ((image && !image.endsWith('.png')) || (audio && !audio.endsWith('.wav'))) throw new Error('Use a PNG image and an optional WAV audio file.')
        const cues = png ? [] : captions(field(input, 'captions'), duration)
        const still = prompt !== undefined ? await imageFromLocal(settings, prompt, call.signal)
          : await localFile(folder, image!, MEDIA_IMAGE_LIMIT)
        const poster = await storeProofImage(dataDir, still)
        if (poster.width > 4096 || poster.height > 4096) throw new Error('Use a PNG up to 4096 × 4096 pixels.')
        const sound = audio ? await localFile(folder, audio, 32 * 1024 * 1024) : undefined
        const result = png ? { bytes: still, vtt: undefined } : await renderVideo(still, sound, cues, duration, call.signal)
        call.signal.throwIfAborted()
        const dir = `media/${name}`
        const file = png ? 'image.png' : 'video.mp4'
        const path = `${dir}/${file}`
        const engine = png ? settings.model : 'FFmpeg'
        const recipe = JSON.stringify(png ? { version: 1, action, name, engine, prompt, size: '512x512' }
          : { version: 1, action, name, engine, image, audio, seconds: duration, captions: cues, imageHash: sha256(still), audioHash: sound && sha256(sound) }, null, 2) + '\n'
        const media: TaskMedia = { path, mime: png ? 'image/png' : 'video/mp4', hash: sha256(result.bytes), bytes: result.bytes.length, engine,
          recipe: `${dir}/recipe.json`, recipeHash: sha256(Buffer.from(recipe)), ...(result.vtt === undefined ? {} : { captionsHash: sha256(Buffer.from(result.vtt)) }) }
        const root = await realpath(folder)
        const target = join(root, dir)
        await mkdir(dirname(target), { recursive: true })
        if (await realpath(dirname(target)) !== dirname(target)) throw new Error('The media output folder must be in the task worktree.')
        await mkdir(target)
        try {
          await writeFile(join(root, path), result.bytes, { flag: 'wx' })
          if (result.vtt !== undefined) await writeFile(join(target, 'captions.vtt'), result.vtt, { flag: 'wx' })
          await writeFile(join(root, media.recipe), recipe, { flag: 'wx' })
          call.signal.throwIfAborted()
        } catch (error) {
          await rm(target, { recursive: true, force: true })
          throw error
        }
        recorded.push({ label: png ? 'Generated image' : 'Rendered video', status: 'passed', at: Date.now(), computer: node, image: poster, media,
          note: `${path} · ${engine} · Recipe: ${media.recipe}` })
        failures.delete(name)
        return `Created ${path} and ${media.recipe}. The result will be attached to Review.`
      } catch (error) {
        if (!call.signal.aborted && (failures.has(name) || failures.size < 4)) {
          const message = error instanceof Error ? error.message : String(error)
          failures.set(name, { label: 'Media output failed', status: 'failed', at: Date.now(), computer: node, note: `${name}: ${message.slice(0, 400)}` })
        }
        throw error
      } finally { active = false }
    },
  }
  return {
    tool,
    async proof(): Promise<TaskProof[]> {
      if (recorded.length === 0) return [...failures.values()]
      // Silent: The attachment can still be checked by its hashes if the Git tree cannot be read.
      const tree = await reviewedTree(folder).catch(() => undefined)
      const checked = await Promise.all(recorded.map(async (line): Promise<TaskProof> => {
        try {
          await readTaskMedia(folder, line.media)
          return { ...line, tree }
        } catch {
          return { ...line, media: undefined, image: undefined, status: 'failed', note: 'The media changed before hand-in. Render or generate it again.' }
        }
      }))
      return [...checked, ...failures.values()]
    },
  }
}
