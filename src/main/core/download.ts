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
  if (existsSync(dest)) return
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
