/**
 * Downloads one pinned file, resuming a partial download and accepting the
 * file only when its SHA-256 matches the pin. The bytes land in
 * `<dest>.part`; the final path appears only after the hash matches, so an
 * existing `dest` is always a verified file.
 */
import { createHash, type Hash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** One file pinned by URL and SHA-256. */
export interface PinnedFile {
  /** Download URL; redirects are followed. */
  readonly url: string
  /** Expected lowercase hex SHA-256 of the whole file. */
  readonly sha256: string
}

/** One file that more than one place serves, byte for byte the same: the places are asked in order. */
export interface MirroredFile {
  readonly urls: readonly string[]
  readonly sha256: string
}

/** Bytes received so far and the total when the server reports it. */
export type DownloadProgress = (done: number, total: number | undefined) => void

async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    yield value
  }
}

async function hashExisting(path: string): Promise<Hash> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash
}

/**
 * Download `file` to `dest` unless a verified copy is already there.
 * @param file - the pinned URL and hash.
 * @param dest - absolute destination path.
 * @param onProgress - called as bytes arrive.
 * @param signal - aborts the download; the partial file is kept for a resume.
 * @returns once `dest` holds the verified file.
 */
export async function downloadVerified(file: PinnedFile, dest: string, onProgress: DownloadProgress = () => {}, signal?: AbortSignal): Promise<void> {
  if (existsSync(dest) && (await hashExisting(dest)).digest('hex') === file.sha256) return
  mkdirSync(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  let offset = existsSync(part) ? statSync(part).size : 0
  let hash = offset > 0 ? await hashExisting(part) : createHash('sha256')

  const response = await fetch(file.url, { ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {}), ...(signal === undefined ? {} : { signal }) })
  if (response.status === 416) {
    // The partial file already holds every byte; only verification is left.
    await response.body?.cancel()
  } else {
    if (response.status === 200 && offset > 0) {
      offset = 0
      hash = createHash('sha256')
    } else if (response.status !== 200 && response.status !== 206) {
      throw new Error(`The download failed with HTTP ${response.status}.`)
    }
    if (response.body === null) throw new Error('The download returned no data.')
    const length = Number(response.headers.get('content-length') ?? 0)
    const total = length > 0 ? offset + length : undefined
    let done = offset
    onProgress(done, total)
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        done += chunk.length
        onProgress(done, total)
        callback(null, chunk)
      },
    })
    await pipeline(Readable.from(chunksOf(response.body)), counter, createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' }))
  }

  const digest = hash.digest('hex')
  if (digest !== file.sha256) {
    unlinkSync(part)
    throw new Error('The downloaded file did not match its checksum and was deleted. Try again.')
  }
  renameSync(part, dest)
}

/**
 * Download a file that several places serve, asking them in order until one gives the whole file. Whichever
 * answers, the file is accepted only when it matches the pin, so it does not matter which place it came from. What
 * one place already sent is kept, and the next place goes on from there.
 * @throws what the last place said, when none of them gave the file. An aborted download is not tried elsewhere.
 */
export async function downloadFromAny(file: MirroredFile, dest: string, onProgress: DownloadProgress = () => {}, signal?: AbortSignal): Promise<void> {
  if (file.urls.length === 0) throw new Error('This download has nowhere to come from.')
  let last: unknown
  for (const url of file.urls) {
    try {
      return await downloadVerified({ url, sha256: file.sha256 }, dest, onProgress, signal)
    } catch (failure) {
      if (signal?.aborted === true) throw failure
      last = failure
    }
  }
  throw last
}

