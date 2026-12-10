import { lstat, opendir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Task } from '../../shared/contract'
import type { ProposedAction } from '../../shared/sparky-proposal'
import { PROJECT_MEDIA_TOOL } from '../../shared/proof'
import { git } from './git'
import { protectedPath, readText } from './task-files'

type Reference = { kind: 'file' | 'function' | 'flow' | 'export' | 'api'; name: string }
type TaskChange = Extract<ProposedAction, { kind: 'create' | 'update' }>

const fileName = /(?<![\w./:\\-])(?:\.\/)?(?:[\w.@-]+\/)*[\w@-]+(?:\.[\w-]+)*\.[a-zA-Z][\w-]{0,11}\b(?![/\\-])/g
const namedFile = /\b(?:file|path)\s+[\x60"']([\w.@/-]+)[\x60"']/gi
const conventionalFile = /(?<![\w./\\-])(?:Makefile|Dockerfile|Gemfile|Rakefile|Procfile|LICENSE)\b(?![./\\-])/g
const callable = /\b([a-zA-Z_$][\w$]*)\(\)/g
const namedFunction = /\b(?:functions?|helpers?|methods?)\s+[\x60"']?([a-zA-Z_$][\w$]*)[\x60"']?(?![\w$])/gi
const functionLabel = /\b([a-zA-Z_$][\w$]*)\s+(?:function|helper|method)\b/gi
const inlineName = /\x60([a-zA-Z_$][\w$]*)\x60/g
const namedFlow = /\b(?:the\s+)?existing\s+([\w-]+(?:[ \t]+[\w-]+){0,6})\s+(?:flows?|workflows?)\b|\bthe\s+([\w-]+)\s+(?:flow|workflow)\b/gi
const quotedFlow = /[\x60"“]([\w][\w .-]{0,79})[\x60"”]\s+(?:flow|workflow)\b/gi
const planned = /\b(?:add|create|introduce|implement|write|new|rename)\b(?:(?!\b(?:existing|use|using|in|from|for|call|change|update|into|with)\b)[^,.;:\n])*$/i

function references(action: TaskChange): Reference[] {
  const found = new Map<string, Reference>()
  for (const text of [action.name, action.prompt, action.acceptance]) {
    if (!text) continue
    const add = (kind: Reference['kind'], name: string, index: number): void => {
      if (planned.test(text.slice(Math.max(0, index - 100), index))) return
      found.set(kind + ':' + name, { kind, name })
    }
    for (const match of text.matchAll(fileName)) {
      const name = match[0]
      // Bare dotted words also describe routes, versions and domains.
      if (name.includes('/') ||
        /\.(?:[cm]?[jt]sx?|json|mdx?|ya?ml|toml|html?|css|scss|py|rs|go|rb|java|kt|swift|cs|cpp|c|h|sh|sql|vue|svelte)$/i.test(name)) {
        add('file', name.replace(/^\.\//, ''), match.index)
      }
    }
    for (const match of text.matchAll(namedFile)) add('file', match[1]!.replace(/^\.\//, ''), match.index)
    for (const match of text.matchAll(conventionalFile)) add('file', match[0], match.index)
    for (const match of text.matchAll(callable)) {
      if (match[1] !== PROJECT_MEDIA_TOOL) add('function', match[1]!, match.index)
    }
    for (const match of text.matchAll(namedFunction)) {
      const name = match[1]!
      if (/[_$]|[a-z][A-Z]/.test(name) || /[\x60"']/.test(match[0]) || /\bexisting\s+$/i.test(text.slice(0, match.index))) {
        add('function', name, match.index)
      }
    }
    for (const match of text.matchAll(functionLabel)) {
      if (match[1] !== PROJECT_MEDIA_TOOL && /[_$]|[a-z][A-Z]/.test(match[1]!)) add('function', match[1]!, match.index)
    }
    for (const match of text.matchAll(inlineName)) {
      if (match[1] !== PROJECT_MEDIA_TOOL && /[_$]|[a-z][A-Z]/.test(match[1]!)) add('function', match[1]!, match.index)
    }
    for (const match of text.matchAll(namedFlow)) {
      for (const name of (match[1] ?? match[2]!).split(/\s+and\s+/i)) add('flow', name, match.index)
    }
    for (const match of text.matchAll(quotedFlow)) add('flow', match[1]!, match.index)
  }
  return [...found.values()]
}

/** Read explicit reuse instructions; file scopes and instructions to create things are separate. */
export function buildReferences(prompt: string): Reference[] {
  const found = new Map<string, Reference>()
  const pathName = /\/|\.(?:[cm]?[jt]sx?|json|mdx?|css|py|rs|go|sql|ya?ml|html)$/i
  const add = (token: string, explicit = false): boolean => {
    const name = token.replace(/^\.\//, '').replace(/\.$/, '')
    const kind = pathName.test(name) ? 'file'
      : /^[a-z_$][\w$]*(?:\.[\w$]+)+$/.test(name) ? 'api'
      : /[_$]|[a-z][A-Z]/.test(name) || explicit ? 'export' : undefined
    if (kind === undefined) return false
    found.set(name, { kind, name })
    return true
  }
  for (const clause of prompt.split(/\n|[;.!?](?=\s|$)/)) {
    const reuse = /\b(?:use|reuse|call|import|requires?|depends on|build on|wire .{1,60}? to)\s+(?:(?:the|existing|current|exported|file|path|hook|function|helper|API|method|export)\s+)*/gi
    for (const match of clause.matchAll(reuse)) {
      const tail = clause.slice(match.index + match[0].length)
      for (const item of tail.split(/\s*(?:,|\band\b|\bfrom\b)\s*/)) {
        const token = /^[`"']?((?:\.\/)?[a-zA-Z_$][\w$./@-]*)/.exec(item)?.[1]
        if (token === undefined) break
        // This name can refer to a Runtime tool rather than an export on the project's main branch.
        const runtimeTool = token === PROJECT_MEDIA_TOOL && !/\b(?:import|file|path|hook|function|helper|api|method|export)\b/i.test(match[0])
        if (!runtimeTool && !add(token, /^[`"'][\w$]+[`"']/.test(item) || item.startsWith(token + '('))) break
        if (!/^[`"']?[\w$./@-]+(?:\(\))?[`"']?\s*$/.test(item)) break
      }
      const from = /\bfrom\s+[`"']?((?:\.\/)?[\w@-]+[\w./@-]*)/gi
      for (const source of tail.matchAll(from)) {
        const name = source[1]!.replace(/\.$/, '')
        if (pathName.test(name)) add(name)
      }
    }
  }
  return [...found.values()]
}

export function prerequisiteProducer(ref: Reference, task: Task, board: readonly Task[]): Task | undefined {
  const candidates = board.filter(candidate => candidate.id !== task.id && candidate.status !== 'Done')
  const named = candidates.filter(candidate => candidate.code !== undefined && task.prompt
    .split(/\n|[;.!?](?=\s|$)/).some(clause => clause.includes(ref.name) && new RegExp(String.raw`\b` + escapeRegex(candidate.code!) + String.raw`\b`, 'i').test(clause)))
  if (named.length === 1) return named[0]
  const producers = candidates.filter(candidate => candidate.files?.some(path => ref.kind === 'file'
    ? path === ref.name || (!ref.name.includes('/') && basename(path) === ref.name)
    : basename(path).replace(/\.[^.]+$/, '') === ref.name)
    || new RegExp(String.raw`\b(?:add|create|implement|introduce|export|expose|provide)\s+(?:(?:a|an|the|new|exported|hook|function|API|method)\s+)*[\x60"']?` + escapeRegex(ref.name) + String.raw`(?![\w$])`, 'i')
      .test(candidate.name + '\n' + candidate.prompt))
  return producers.length === 1 ? producers[0] : undefined
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const words = (value: string): string => value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._/-]+/g, ' ').toLowerCase()
const searchable = /\.(?:[cm]?[jt]sx?|json|mdx?|ya?ml|toml|html?|py|rs|go|rb|java|kt|swift|cs|cpp|c|h|sh|sql|vue|svelte)$/i
const skipped = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'target', 'out'])

function evidence({ kind, name }: Reference): { source: RegExp; path?: RegExp } {
  if (kind === 'api') {
    const id = escapeRegex(name)
    return { source: new RegExp(String.raw`['"]${id}['"]\s*:|\b(?:handle|register|route|method)\s*\(\s*['"]${id}['"]\s*,`) }
  }
  if (kind === 'export') {
    const id = escapeRegex(name)
    return { source: new RegExp(String.raw`\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:(?:function\s*\*?|const|let|var|class|type|interface|enum)\s+${id}\b|\{[^}]*\b${id}\b[^}]*\})`) }
  }
  if (kind === 'function') {
    const id = escapeRegex(name)
    return { source: new RegExp(
      String.raw`(?:\b(?:function\s*\*?|def|fn|func|fun)\s+${id}\s*(?:<[^>\n]+>)?\s*\(|^[ \t]*(?:(?:export|public|private|protected|static|async|override)[ \t]+)*${id}\s*(?:<[^>\n]+>)?\s*\([^\n]*\)\s*(?::[^=;{\n]+)?\{|\b${id}\s*[:=]\s*(?:async\s+)?(?:function\b|(?:\([^\n]*\)|[\w$]+)\s*(?::[^=\n]+)?=>))`, 'm') }
  }
  const parts = words(name).trim().split(/\s+/)
  const namePattern = parts.map(escapeRegex).join('[ \\t]+')
  const source = new RegExp('\\b' + namePattern + (parts.length === 1 ? '[ \\t]+(?:flows?|workflows?)' : '') + '\\b')
  return { source, path: parts.length > 1 ? source : new RegExp('\\bworkflows\\s+' + namePattern + '$|' + source.source) }
}

async function search(folder: string, wanted: Reference[], signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  const root = await realpath(folder)
  // Check exact paths directly so a large tree cannot hide a file named by its path.
  let complete = true
  for (const ref of [...wanted]) {
    if (signal.aborted) return false
    if (ref.kind !== 'file' || !ref.name.includes('/') ||
      ref.name.split('/').some(part => part === '' || part === '.' || part === '..') || protectedPath(ref.name)) continue
    try {
      const target = join(root, ref.name)
      if (await realpath(target) === target && (await lstat(target)).isFile()) wanted.splice(wanted.indexOf(ref), 1)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') complete = false
    }
  }
  const checks = new Map(wanted.filter(ref => ref.kind !== 'file').map(ref => [ref, evidence(ref)]))
  const folders = ['']
  let entries = 0
  let bytes = 0
  for (const directory of folders) {
    if (wanted.length === 0) break
    try {
      const target = join(root, directory)
      if (await realpath(target) !== target) { complete = false; continue }
      for await (const entry of await opendir(target)) {
        if (signal.aborted || ++entries > 20_000) return false
        const path = directory ? directory + '/' + entry.name : entry.name
        if (protectedPath(path) || entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if ((!entry.name.startsWith('.') || entry.name === '.github') && !skipped.has(entry.name)) folders.push(path)
          continue
        }
        if (!entry.isFile()) continue
        let source: string | undefined
        if (searchable.test(path) && wanted.some(ref => ref.kind !== 'file')) {
          if (bytes >= 16_000_000) { complete = false }
          else {
            try {
              const contents = readText(join(root, path))
              if ('text' in contents) { source = contents.text; bytes += Buffer.byteLength(source) }
            } catch {
              // Silent: An unreadable file leaves the remaining references unverified.
              complete = false
            }
          }
        }
        const flowPath = words(path.replace(/\.[^.\/]+$/, ''))
        const flowSource = source === undefined ? undefined : words(source)
        for (let index = wanted.length - 1; index >= 0; index--) {
          const ref = wanted[index]!
          const check = checks.get(ref)
          const matches = ref.kind === 'file' ? (ref.name.includes('/') ? path : basename(path)) === ref.name
            : check?.path?.test(flowPath) || (source !== undefined && check?.source.test(ref.kind === 'flow' ? flowSource! : source))
          if (matches) wanted.splice(index, 1)
        }
        if (wanted.length === 0) return true
      }
    } catch {
      // Silent: An unreadable directory leaves the scan incomplete, but other directories can still be checked.
      complete = false
    }
  }
  return complete
}

/** Only report names from the proposed text. Repository contents never go into chat. */
export async function proposalReferenceNote(folder: string | undefined, actions: readonly ProposedAction[], signal: AbortSignal): Promise<string | undefined> {
  const unique = new Map<string, Reference>()
  for (const action of actions) {
    if (action.kind !== 'create' && action.kind !== 'update') continue
    for (const ref of references(action)) unique.set(ref.kind + ':' + ref.name, ref)
  }
  const wanted = [...unique.values()].slice(0, 40)
  if (!wanted.length) return undefined
  // Silent: When the check cannot run, the proposal says nothing about missing names.
  const complete = folder !== undefined && await search(folder, wanted, signal).catch(() => false)
  // Silent: A main branch that cannot be read leaves the references unverified, which is not shown.
  const missing = !complete || folder === undefined ? undefined
    : wanted.length === 0 ? [] : await absentFromMain(folder, wanted, signal).catch(() => undefined)
  const names = missing?.map(ref => ref.kind + ' ' + ref.name).join(', ')
  const note = names ? 'Not found in the local project folder: ' + names + '.' : ''
  return [note, unique.size > 40 ? 'Some references were beyond the proposal check limit.' : ''].filter(Boolean).join(' ') || undefined
}

const MAIN_REFS = ['refs/remotes/origin/main', 'refs/heads/main']
const MAIN_CANDIDATES = 100

/**
 * The local folder may be on another branch or behind. A name that exists on the project's main branch is not missing.
 * @returns the references main does not hold, all of them when the folder is not a Git repository, or undefined when main cannot be read.
 */
async function absentFromMain(folder: string, wanted: readonly Reference[], signal: AbortSignal): Promise<Reference[] | undefined> {
  const inside = await git(folder, ['rev-parse', '--is-inside-work-tree'], 5_000, signal)
  if (inside.code === 128) return [...wanted]
  if (inside.code !== 0 || signal.aborted) return undefined
  const refs: string[] = []
  for (const ref of MAIN_REFS) {
    if ((await git(folder, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], 5_000, signal)).code === 0) refs.push(ref)
  }
  if (refs.length === 0) return undefined
  return absentFromRefs(folder, wanted, refs, signal)
}

export function missingBuildReferences(folder: string, wanted: readonly Reference[], commit: string, signal: AbortSignal): Promise<Reference[] | undefined> {
  return absentFromRefs(folder, wanted, [commit], signal)
}

async function absentFromRefs(folder: string, wanted: readonly Reference[], refs: string[], signal: AbortSignal): Promise<Reference[] | undefined> {
  let remaining = [...wanted]
  for (const ref of refs) {
    if (remaining.length === 0) break
    const listing = await git(folder, ['ls-tree', '-r', '--name-only', '-z', ref], 10_000, signal)
    if (listing.code !== 0 || signal.aborted) return undefined
    const paths = listing.stdout.split('\0').filter(path => path !== '' && !protectedPath(path))
    const names = new Set(paths.map(path => basename(path)))
    const inPaths = new Set(paths)
    remaining = remaining.filter(item => item.kind !== 'file' || !(item.name.includes('/') ? inPaths.has(item.name) : names.has(item.name)))
    for (const item of remaining.filter(each => each.kind !== 'file')) {
      const check = evidence(item)
      const needle = item.kind === 'flow' ? words(item.name).trim().split(/\s+/)[0]! : item.name
      const found = await git(folder, ['grep', '-l', '-i', '-F', '-e', needle, ref, '--'], 20_000, signal)
      if (found.code !== 0 && found.code !== 1) return undefined
      const buildReference = item.kind === 'export' || item.kind === 'api'
      const candidates = found.stdout.split('\n').map(line => line.slice(ref.length + 1))
        .filter(path => path !== '' && searchable.test(path) && !protectedPath(path)
          && !path.split('/').some(part => skipped.has(part))
          && (!buildReference || (!/\.(?:mdx?|json|ya?ml|toml)$/i.test(path) && !/(?:^|\/)(?:tests?|__tests__|docs)\/|\.(?:test|spec)\.[^.]+$/i.test(path))))
        .slice(0, MAIN_CANDIDATES)
      let present = item.kind === 'flow' && paths.some(path => check.path?.test(words(path.replace(/\.[^.\/]+$/, ''))))
      for (const path of present ? [] : candidates) {
        const shown = await git(folder, ['show', ref + ':' + path], 10_000, signal)
        if (shown.code === 0 && check.source.test(item.kind === 'flow' ? words(shown.stdout) : shown.stdout)) { present = true; break }
      }
      if (present) remaining = remaining.filter(each => each !== item)
    }
  }
  return signal.aborted ? undefined : remaining
}
