import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'
import type { Entry } from 'yauzl'

const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024
const MAX_ENTRIES = 4096
export const MAX_MANIFEST_BYTES = 256 * 1024

function entryPath(entry: Entry): { path: string; directory: boolean } {
  const directory = entry.fileName.endsWith('/')
  const path = directory ? entry.fileName.slice(0, -1) : entry.fileName
  const parts = path.split('/')
  if (path.length > 240 || parts.length > 16 || parts.some(part =>
    !/^[A-Za-z0-9._ -]+$/.test(part) || part.trim() !== part || part.endsWith('.') ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(part)
  )) {
    throw new Error('Unsafe archive path')
  }

  const type = (entry.externalFileAttributes >>> 16) & 0o170000
  const dosSpecial = entry.externalFileAttributes & 0x448
  const dosDirectory = entry.externalFileAttributes & 0x10
  if (dosSpecial || (dosDirectory && !directory) ||
    (type !== 0 && type !== (directory ? 0o040000 : 0o100000))) {
    throw new Error('Archive contains a link or special file')
  }
  return { path, directory }
}

export async function extractPluginArchive(archive: string, destination: string): Promise<void> {
  const zip = await openPromise(archive, { autoClose: false, strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error('Archive has too many entries')
    await mkdir(destination, { mode: 0o700 })
    const paths = new Map<string, string>()
    const entries = new Set<string>()
    let total = 0
    for await (const entry of zip.eachEntry()) {
      const { path, directory } = entryPath(entry)
      if (entries.has(path)) throw new Error('Archive contains a duplicate entry')
      entries.add(path)

      // Check implicit directories too, so extraction is portable across case-sensitive and insensitive filesystems.
      let prefix = ''
      for (const part of path.split('/')) {
        prefix = prefix ? prefix + '/' + part : part
        const key = prefix.toLowerCase()
        if (paths.has(key) && paths.get(key) !== prefix) throw new Error('Archive contains conflicting paths')
        paths.set(key, prefix)
      }

      total += entry.uncompressedSize
      if (total > MAX_EXTRACTED_BYTES || (path === 'plugin.json' && entry.uncompressedSize > MAX_MANIFEST_BYTES)) {
        throw new Error('Archive exceeds the extraction size limit')
      }
      if (directory && entry.uncompressedSize !== 0) throw new Error('Archive directory contains file data')
      const target = join(destination, path)
      await mkdir(directory ? target : dirname(target), { recursive: true, mode: 0o700 })
      const source = await zip.openReadStreamPromise(entry)
      async function* checkedContents(): AsyncGenerator<Buffer> {
        let crc = 0
        for await (const chunk of source) {
          crc = crc32(chunk, crc)
          yield chunk
        }
        if (crc !== entry.crc32) throw new Error('Archive entry CRC mismatch')
      }
      try {
        if (directory) {
          for await (const chunk of checkedContents()) {
            if (chunk.length) throw new Error('Archive directory contains file data')
          }
        } else {
          await pipeline(checkedContents(), createWriteStream(target, { flags: 'wx', mode: 0o600 }))
        }
      } finally {
        source.destroy()
      }
    }
    if (!entries.has('plugin.json')) throw new Error('Archive is missing root plugin.json')
  } finally {
    zip.close()
  }
}
