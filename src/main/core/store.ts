/** Small JSON files in the app's data folder, written atomically. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Read a JSON file, or return the fallback when it does not exist.
 * @param path - absolute file path.
 * @param fallback - value used when the file is missing.
 * @returns the parsed value. The caller validates its fields.
 */
export function readJson(path: string, fallback: unknown): unknown {
  if (!existsSync(path)) return fallback
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

/**
 * Write a JSON file through a temporary file and a rename, so a crash never
 * leaves half a file behind.
 * @param path - absolute file path.
 * @param value - value to serialize.
 */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}
