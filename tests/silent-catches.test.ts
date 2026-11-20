import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', 'src', 'main')

function sources(folder: string): string[] {
  return readdirSync(folder).flatMap(name => {
    const path = join(folder, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : []
  })
}

/**
 * Every `.catch` in the main process that drops its error (a handler without a parameter) says why it may, in a
 * `Silent:` comment on its line or the three before it. A handler that takes the error journals or rethrows it.
 */
describe('silent catches', () => {
  it('give a reason for every dropped error in src/main', () => {
    const unexplained: string[] = []
    for (const file of sources(ROOT)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        if (!/\.catch\(\s*(async\s*)?\(\s*\)(\s*:\s*\w+)?\s*=>/.test(line)) return
        const near = lines.slice(Math.max(0, index - 3), index + 1).join('\n')
        if (!near.includes('Silent:')) unexplained.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim()}`)
      })
    }
    expect(unexplained).toEqual([])
  })
})
