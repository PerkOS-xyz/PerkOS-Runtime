/**
 * How a tool call reads in the chat: one line for what it did, and the end of
 * what it returned, kept short.
 */
import { isAbsolute, relative } from 'node:path'

function parse(args: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(args)
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  } catch {
    // Arguments still streaming or not JSON: show the tool's name alone.
    return {}
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** A path inside the folder, relative to it; any other path as it is. */
function shown(path: string, folder: string): string {
  if (!isAbsolute(path)) return path
  const inside = relative(folder, path)
  return inside === '' ? '.' : inside.startsWith('..') ? path : inside
}

/**
 * @param name - the tool, such as `bash` or `edit`.
 * @param args - its arguments as JSON.
 * @param folder - the conversation's folder, for shorter paths.
 * @returns one line: the command, the file or the pattern.
 */
export function describeTool(name: string, args: string, folder: string): string {
  const input = parse(args)
  const command = text(input['command'])
  if (command !== undefined) return `$ ${command.split('\n')[0]?.slice(0, 160) ?? ''}`
  const path = text(input['file_path']) ?? text(input['path'])
  const pattern = text(input['pattern'])
  if (pattern !== undefined) return path === undefined ? pattern : `${pattern} in ${shown(path, folder)}`
  if (path !== undefined) return shown(path, folder)
  if (name === 'todo_write') return 'Updated the to-do list'
  return name
}

/**
 * @param output - what the tool returned.
 * @param limit - the most characters to keep.
 * @returns the end of it, which holds the result for shells and tests.
 */
export function shortOutput(output: string, limit = 600): string {
  const trimmed = output.trim()
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`
}

/**
 * A tool can return normally and still have failed: a command that exits
 * with an error, or one the sandbox stopped.
 * @param ok - whether the tool itself reported success.
 * @param output - what it returned.
 * @returns whether the chat should show it as failed.
 */
export function toolFailed(ok: boolean, output: string): boolean {
  return !ok || /\[exit code: (?!0\])-?\d+\]/.test(output) || /\[sandbox: [^\]]*denied/.test(output)
}
