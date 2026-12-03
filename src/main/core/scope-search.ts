import { basename } from 'node:path'
import ts from 'typescript'
import type { Project, Task } from '../../shared/contract'
import { git } from './git'
import { MOST_SCOPE_FILES, readMissingFilePaths, scopePath, scopePathList, scopeSource, taskScope, validateScopePaths } from './task-scope'

const identifier = /^[a-z_$][\w$]*$/i
const qualifiedName = /^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*$/i
const distinctive = /[_$]|[a-z\d][A-Z]/
const eventName = /^[\w$-]+(?:[/:][\w$-]+)+$/
const eventMethods = new Set(['on', 'once', 'off', 'emit', 'addListener', 'removeListener', 'addEventListener', 'removeEventListener', 'dispatchEvent'])
const MOST_FILES_PER_NAME = 25
const codePaths = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map(ext => ':(icase)*.' + ext)
const excludedPaths = /(?:^|\/)(?:docs|scripts|__snapshots__)(?:\/|$)|\.snap\./i
const sharedTypes = /(?:^|\/)contract\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/i
type ScopeTask = Pick<Task, 'name' | 'prompt' | 'acceptance' | 'files'>

function taskNames(task: ScopeTask, seeds: string[]): string[] {
  const files = new Set([...(task.files ?? []), ...seeds].flatMap(path => [path, basename(path)]))
  const isFile = (token: string): boolean => files.has(token) || scopeSource.test(token)
  const names = new Set<string>()
  for (const field of [task.name, task.prompt, task.acceptance]) {
    if (!field) continue
    const text = field.replace(/^\s*(?:\*\*)?Files:(?:\*\*)?[ \t].*$/gim, '')
    for (const [token] of text.matchAll(/[\w$./:@-]+/g)) {
      const name = token.replace(/\.+$/, '')
      if (isFile(name)) continue
      if (eventName.test(name)) names.add(name)
      if (qualifiedName.test(name)) {
        const member = name.split('.').at(-1)!
        if (distinctive.test(member)) names.add(member)
      }
    }
    for (const match of text.matchAll(/[\x60"']([\w$.]+)[\x60"']|(?<![\w$])([a-zA-Z_$][\w$]*)\(|\b(?:interface|type|class|enum) ([A-Z][\w$]*)\b/g)) {
      const token = match[1] ?? match[2] ?? match[3]!
      if (isFile(token)) continue
      const name = token.split('.').at(-1)!
      if (identifier.test(name)) names.add(name)
    }
  }
  if ([...names].some(name => eventName.test(name))) {
    for (const method of eventMethods) names.delete(method)
  }
  return [...names].sort()
}

function pattern(name: string, letters: string): string {
  const escaped = name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
  const word = letters + (eventName.test(name) ? '_$/:-' : '_$')
  return '(^|[^' + word + '])' + escaped + '($|[^' + word + '])'
}

function searchable(path: string): boolean {
  return scopeSource.test(path) && !excludedPaths.test(path)
}

/** Verify that a name is used in code, including references through a named import alias. */
function usedNames(path: string, code: string, names: string[]): string[] {
  const parsed = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true)
  const wanted = new Set(names)
  const found = new Set<string>()
  const aliases = new Map<string, string>()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const entry of bindings.elements) {
        if (entry.propertyName && wanted.has(entry.propertyName.text)) aliases.set(entry.name.text, entry.propertyName.text)
      }
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) return
    if (ts.isIdentifier(node)) {
      if (wanted.has(node.text)) found.add(node.text)
      const alias = aliases.get(node.text)
      if (alias !== undefined) found.add(alias)
    } else if (ts.isStringLiteralLike(node) && wanted.has(node.text)) {
      const parent = node.parent
      const modulePath = (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node)
        || (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
        || (ts.isCallExpression(parent) && parent.arguments[0] === node
          && (parent.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(parent.expression) && parent.expression.text === 'require')))
      if (!modulePath) found.add(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return names.filter(name => found.has(name))
}

type Match = { names: string[]; testOf?: string }

/** Use a single grep of the pinned tree to count candidate paths for each task name. */
async function findMatches(folder: string, main: string, names: string[], signal: AbortSignal) {
  const matches = new Map<string, Match>()
  const dropped: string[] = []
  if (names.length === 0) return { matches, dropped }

  const patterns = names.flatMap(name => ['-e', pattern(name, '[:alnum:]')])
  const found = await git(folder, ['grep', '-I', '-z', '--no-textconv', '--no-line-number', '--no-column', '--no-color',
    '-E', ...patterns, main, '--', ...codePaths], 20_000, signal)
  signal.throwIfAborted()
  if (found.code !== 0 && found.code !== 1) return

  const lookups = names.map(name => ({ name, regex: new RegExp(pattern(name, 'a-zA-Z0-9')), paths: new Set<string>() }))
  const prefix = main + ':'
  let previous = ''
  let path: string | undefined
  // Each grep result is a NUL-terminated tree path followed by one source line.
  for (const match of found.stdout.matchAll(/(?:^|\n)([^\0]+)\0([^\n]*)/g)) {
    const file = match[1]!
    if (file !== previous) {
      previous = file
      const relative = file.slice(prefix.length)
      path = file.startsWith(prefix) && searchable(relative) ? scopePath(folder, relative) : undefined
    }
    if (path === undefined) continue
    for (const { regex, paths } of lookups) {
      if (paths.size <= MOST_FILES_PER_NAME && !paths.has(path) && regex.test(match[2]!)) paths.add(path)
    }
  }

  const candidates = new Map<string, string[]>()
  for (const { name, paths } of lookups) {
    if (paths.size > MOST_FILES_PER_NAME) {
      dropped.push(name)
      continue
    }
    for (const path of paths) {
      const existing = candidates.get(path)
      if (existing) existing.push(name)
      else candidates.set(path, [name])
    }
  }

  const entries = [...candidates]
  for (let index = 0; index < entries.length; index += 8) {
    const batch = await Promise.all(entries.slice(index, index + 8).map(async ([path, wanted]) => {
      const file = await git(folder, ['show', main + ':' + path], undefined, signal)
      return { path, wanted, file }
    }))
    signal.throwIfAborted()
    for (const { path, wanted, file } of batch) {
      if (file.code !== 0) return
      const names = usedNames(path, file.stdout, wanted)
      if (names.length) matches.set(path, { names })
    }
  }
  return { matches, dropped }
}

async function migrationMatches(folder: string, main: string, task: ScopeTask, seeds: string[], signal: AbortSignal) {
  const found = await findMatches(folder, main, taskNames(task, seeds), signal)
  if (found === undefined) return
  const { matches } = found
  const linked = new Map<string, Match>()
  const relatedTests = taskScope(folder, { testsOnly: true })
  for (const path of new Set([...seeds, ...matches.keys()])) {
    // A shared contract's importers do not identify tests for the task.
    if (!searchable(path) || sharedTypes.test(path)) continue
    for (const test of relatedTests([path])) {
      if (test !== path && searchable(test) && !matches.has(test) && !linked.has(test)) {
        linked.set(test, { names: matches.get(path)?.names ?? [], testOf: path })
      }
    }
  }
  if (linked.size) {
    const tracked = await git(folder, ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', main, '--', ...linked.keys()], undefined, signal)
    signal.throwIfAborted()
    if (tracked.code !== 0) return
    for (const path of tracked.stdout.split('\0')) {
      const match = linked.get(path)
      if (match !== undefined) matches.set(path, match)
    }
  }
  return found
}

type BuilderScopeRequest = ({ added: string[] } | { error: string; builderFiles?: string[] }) & {
  dropped?: string[]
  excludedMatches?: string[]
}

export async function searchBuilderScope(
  answer: string, task: ScopeTask, folder: string, main: string | undefined, project: Project, signal: AbortSignal,
): Promise<BuilderScopeRequest | undefined> {
  const asked = readMissingFilePaths(answer)
  if (asked === undefined) return
  const checked = validateScopePaths(asked, folder, project)
  if ('error' in checked) return checked
  const withinLimit = asked.length <= MOST_SCOPE_FILES
  const current = new Set(task.files)
  const builderFiles = checked.paths.filter(path => !current.has(path))
  if (!builderFiles.length && withinLimit) return
  const found = main === undefined ? { matches: new Map<string, Match>(), dropped: [] }
    : await migrationMatches(folder, main, task, checked.paths, signal)
  if (found === undefined) return { error: 'Main could not be searched for related files. Requested paths are ' + scopePathList(checked.paths) + '.' }
  const { matches, dropped } = found
  const report = dropped.length ? { dropped } : {}
  const proposed = new Set(builderFiles)
  const extras = [...matches.keys()].filter(path => !current.has(path) && !proposed.has(path)).sort()
  const describe = (path: string): string => {
    const match = matches.get(path)
    const reasons = [match?.names.length ? 'matched ' + match.names.join(', ') : '',
      match?.testOf === undefined ? '' : 'related test for ' + match.testOf].filter(Boolean)
    return '- ' + JSON.stringify(path) + (reasons.length ? ' (' + reasons.join(', ') + ')' : '')
  }
  const combined = [...builderFiles, ...extras]
  if (withinLimit && combined.length > MOST_SCOPE_FILES) {
    return { added: builderFiles, excludedMatches: extras.map(describe), ...report }
  }
  const expansion = validateScopePaths(combined, folder, project)
  if ('error' in expansion) return { ...expansion, ...report }
  if (withinLimit && expansion.paths.length <= MOST_SCOPE_FILES) return { added: expansion.paths, ...report }

  const error = [
    'Adding more than ' + MOST_SCOPE_FILES + ' files needs your decision.',
    'Builder’s files', ...checked.paths.map(describe),
    ...(extras.length ? ['Files found by search', ...extras.map(describe)] : []),
  ].join('\n')
  return { error, builderFiles: builderFiles.length ? builderFiles : undefined, ...report }
}
