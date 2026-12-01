import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import type { Project, Task } from '../../shared/contract'
import { sensitiveMergePath } from './merge-sensitive'
import { isShotManifestPath } from './proof-manifest'
import { protectedPath } from './task-files'

export const scopeSource = /\.[cm]?[jt]sx?$/i
const test = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i
const requestedTest = /^tests\/|\.(?:test|spec)\.[^/]+$/i
const ignored = new Set(['.agents', '.aws', '.codex', 'node_modules', 'vendor', 'dist', 'out', 'coverage'])

function safePath(path: string): boolean {
  return path.length <= 300 && path.trim() === path && !/[:\\\x00-\x1f\x7f]/.test(path)
    && !path.split('/').some(part => !part || part === '.' || part === '..' || ignored.has(part.toLowerCase())) && !protectedPath(path)
}

function stem(path: string): string {
  return basename(path).replace(scopeSource, '').replace(/\.(?:test|spec)$/, '')
}

const defaults = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }

function scopeResolver(root: string, options: ts.CompilerOptions = defaults) {
  return { options, cache: ts.createModuleResolutionCache(root, path => path, options) }
}

type ScopeResolver = ReturnType<typeof scopeResolver>

function configResolver(root: string, config: string, inherited: ScopeResolver): ScopeResolver {
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => {},
  })
  return parsed ? scopeResolver(root, { ...defaults, ...parsed.options }) : inherited
}

function moduleReferences(root: string, full: string, code: string, { options, cache }: ScopeResolver,
  add: (dependency: string, reExport: boolean) => void): void {
  const parsed = ts.createSourceFile(full, code, ts.ScriptTarget.Latest, true)
  function link(specifier: ts.Node | undefined, reExport = false): void {
    if (!specifier || !ts.isStringLiteralLike(specifier)
      || (!specifier.text.startsWith('.') && !options.paths && !options.baseUrl)) return
    const resolved = ts.resolveModuleName(specifier.text, full, options, ts.sys, cache).resolvedModule
    if (!resolved) return
    const dependency = relative(root, resolved.resolvedFileName).split(sep).join('/')
    if (safePath(dependency)) add(dependency, reExport)
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) link(node.moduleSpecifier)
    if (ts.isExportDeclaration(node)) link(node.moduleSpecifier, true)
    if (ts.isExternalModuleReference(node)) link(node.expression)
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) link(node.argument.literal)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) link(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(parsed)
}

/** Build a file-scope expander with a shared scan for callers and related tests. */
export function taskScope(folder: string | undefined, { testsOnly = false } = {}): (files: string[]) => string[] {
  const imports = new Map<string, Set<string>>()
  const exports = new Map<string, Set<string>>()
  const tests = new Set<string>()
  let indexed = false

  function index(root: string): void {
    function walk(directory: string, inherited: ScopeResolver): void {
      let entries
      // Silent: an unreadable directory contributes no import or test paths.
      try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
      const config = entries.find(entry => entry.isFile() && entry.name === 'tsconfig.json')
      const resolver = config ? configResolver(root, join(directory, config.name), inherited) : inherited
      for (const entry of entries) {
        const full = join(directory, entry.name)
        const path = relative(root, full).split(sep).join('/')
        if (!safePath(path)) continue
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.')) walk(full, resolver)
          continue
        }
        if (!entry.isFile() || !scopeSource.test(path)) continue
        if (test.test(path)) tests.add(path)
        let code: string
        // Silent: an unreadable source file contributes no import links.
        try { code = readFileSync(full, 'utf8') } catch { continue }
        moduleReferences(root, full, code, resolver, (dependency, reExport) => {
          const graph = reExport ? exports : imports
          const users = graph.get(dependency) ?? new Set<string>()
          users.add(path)
          graph.set(dependency, users)
        })
      }
    }
    walk(root, scopeResolver(root))
  }

  return files => {
    if (!folder || !files.some(path => safePath(path) && scopeSource.test(path))) return files
    if (!indexed) {
      index(resolve(folder))
      indexed = true
    }
    const scope = new Set(files)
    if (!testsOnly) {
      const modules = new Set(files)
      for (const path of modules) {
        for (const barrel of exports.get(path) ?? []) {
          modules.add(barrel)
          scope.add(barrel)
        }
        for (const importer of imports.get(path) ?? []) scope.add(importer)
      }
    }
    const names = new Set([...scope].map(stem))
    const tested = new Set(scope)
    for (const path of tested) {
      for (const barrel of exports.get(path) ?? []) tested.add(barrel)
      for (const importer of imports.get(path) ?? []) {
        if (tests.has(importer)) {
          scope.add(importer)
          tested.add(importer)
        }
      }
    }
    for (const path of tests) {
      if (names.has(stem(path))) scope.add(path)
    }
    return [...scope]
  }
}

/** The most files one scope stop may add by itself; a longer list goes to the person. */
export const MOST_SCOPE_FILES = 6

function readScopeStop(answer: string): unknown {
  try { return JSON.parse(answer) } catch {
    // Silent: a builder may put the notice after a short explanation on the last line.
    const last = answer.trim().split('\n').at(-1)?.trim()
    if (!last?.startsWith('{')) return
    // Silent: an invalid last line may still be a prose scope request.
    try { return JSON.parse(last) } catch { return undefined }
  }
}

export function explicitMissingFileReply(answer: string): boolean {
  const reply = readScopeStop(answer)
  return typeof reply === 'object' && reply !== null && 'action' in reply && reply.action === 'missing_allowed_file'
}

/** An existing or new file path inside the folder, with no symbolic links. */
export function scopePath(folder: string, path: unknown, mode?: 'mention' | 'file-list' | 'existing'): string | undefined {
  if (typeof path !== 'string' || !safePath(path)) return
  let current = resolve(folder)
  const parts = path.split('/')
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    try {
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (stat === undefined) {
        if (mode === 'existing') return
        // An explicit Files list can name new files in the checkout root too.
        const knownFolder = index > 0 || (mode === 'file-list' && parts.length === 1)
        if (mode === undefined || (knownFolder && /^\.[\p{L}\p{N}_-]+$/u.test(extname(path)))) return path
        return
      }
      if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return
    // Silent: an inaccessible path cannot be added automatically.
    } catch { return undefined }
  }
  return path
}

export function scopePathList(paths: readonly unknown[]): string {
  return paths.map(path => typeof path === 'string' ? JSON.stringify(path) : '(invalid path)').join(', ')
}

/** A scope addition is all-or-nothing. Both review and build use the same path rules. */
export function scopeExpansion(
  asked: readonly unknown[], folder: string, files: readonly string[], project?: Project,
): { added: string[] } | { error: string } {
  if (asked.length > MOST_SCOPE_FILES) {
    return { error: `Adding more than ${MOST_SCOPE_FILES} files needs your decision. Requested paths are ${scopePathList(asked)}.` }
  }
  const checked = validateScopePaths(asked, folder, project)
  return 'error' in checked ? checked : { added: checked.paths.filter(path => !files.includes(path)) }
}

/** Read imports only for the requested tests. Each test must independently match the task. */
export function requestedTestImports(asked: readonly unknown[], folder: string, files: readonly string[], project: Project):
  { imports: Map<string, Set<string>> } | { error: string } | 'check' | undefined {
  if (!asked.every(path => typeof path === 'string' && requestedTest.test(path))) return
  const request = scopeExpansion(asked, folder, files, project)
  if ('error' in request) return request
  if (!request.added.length || !asked.every(path => typeof path === 'string' && scopeSource.test(path))) return 'check'
  const root = resolve(folder)
  const resolvers = new Map<string, ScopeResolver>()
  const rootResolver = scopeResolver(root)
  function resolver(directory: string): ScopeResolver {
    const cached = resolvers.get(directory)
    if (cached) return cached
    const inherited = directory === root ? rootResolver : resolver(dirname(directory))
    const config = join(directory, 'tsconfig.json')
    const local = relative(root, config).split(sep).join('/')
    const resolved = scopePath(root, local, 'existing') ? configResolver(root, config, inherited) : inherited
    resolvers.set(directory, resolved)
    return resolved
  }
  const imports = new Map<string, Set<string>>()
  for (const path of request.added) {
    if (!scopePath(root, path, 'existing')) return 'check'
    const full = join(root, path)
    let code: string
    // Silent: without readable imports, leave the whole request to the existing check.
    try { code = readFileSync(full, 'utf8') } catch { return 'check' }
    const dependencies = new Set<string>()
    moduleReferences(root, full, code, resolver(dirname(full)), (dependency, reExport) => {
      if (!reExport && dependency !== path) dependencies.add(dependency)
    })
    if (!dependencies.size) return 'check'
    imports.set(path, dependencies)
  }
  return { imports }
}

export function validateScopePaths(asked: readonly unknown[], folder: string, project?: Project): { paths: string[] } | { error: string } {
  const invalid = asked.filter(path => scopePath(folder, path) === undefined
    || (project !== undefined && typeof path === 'string' && sensitiveMergePath(project, path)))
  if (invalid.length > 0) {
    return { error: `The request includes an invalid file path or a protected path (${scopePathList(invalid)}). Requested paths are ${scopePathList(asked)}.` }
  }
  return { paths: [...new Set(asked as string[])] }
}

function prosePaths(text: string): string[] {
  const pathLike = /[/\\]|\.[\p{L}\p{N}_-]+(?:$|:)|^(?:README|LICENSE|Makefile|Dockerfile|Gemfile|Rakefile|Procfile)$/iu
  const tokens = /`([^`\r\n]+)`|"([^"\r\n]+)"|“([^”\r\n]+)”|(?<!\w)'([^'\r\n]+)'|[^\s`"“”'()\[\]{},;!?<>*]+/g
  return Array.from(text.matchAll(tokens), ([token, code, double, curly, single]) => code ?? double ?? curly ?? single ?? token.replace(/\.$/, ''))
    .filter(path => pathLike.test(path))
}

/** Existing files explicitly named in inline code anywhere in the brief. */
export function backtickedScopeFiles(prompt: string, folder: string, project: Project): string[] {
  const files = new Set<string>()
  for (const [, path] of prompt.matchAll(/`([^`\r\n]+)`/g)) {
    if (path !== undefined && scopePath(folder, path, 'existing') !== undefined && !sensitiveMergePath(project, path)) files.add(path)
  }
  return [...files]
}

export function suggestedScopeFiles(prompt: string, folder: string, project?: Project): string[] {
  const line = /^[ \t]*(?:\*\*)?Files:(?:\*\*)?[ \t]*(.*)$/im.exec(prompt)?.[1]
  return line === undefined ? [] : prosePaths(line).filter(path =>
    scopePath(folder, path, 'file-list') !== undefined && (project === undefined || !sensitiveMergePath(project, path)))
}

/** Keep the board's scope, or seed it from the brief when it has no allowed list yet. */
export function scopeWithAdditions(task: Pick<Task, 'files' | 'prompt'>, added: readonly string[], folder: string, project: Project): string[] {
  const existing = task.files?.length ? task.files : suggestedScopeFiles(task.prompt, folder, project)
  return [...new Set([...existing, ...added])]
}

function proseScopePaths(answer: string): string[] | undefined {
  const needsFiles = /\b(?:needs?|requires?)\b(?!\s+(?:to (?:run|rerun|execute|verify|know|decide)|running|rerunning|executing|verifying)\b)/i
  const neededFiles = /\b(?:(?:required|missing|additional) (?:allowed )?(?:files|paths)|(?:files|paths|are|is) (?:still )?(?:needed|required|missing))\b/i
  const outsideScope = /\boutside (?:the |my )?(?:allowed|named|listed|permitted|file scope|scope)\b/i
  const needsEdits = /\b(?:without (?:editing|changing|updating|modifying|touching)|(?:must|would have to) (?:also )?(?:edit|change|update|modify|touch))\b/i
  const noNeed = /\b(?:no (?:need|(?:changes|edits|files) (?:(?:are|were) )?needed)|(?:not|don't|doesn't|didn't) (?:need|require|needed|required)|(?:needed|required) no (?:changes|edits|files))\b/i

  const paths: string[] = []
  let inList = false
  for (const line of answer.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const item = /^\s*(?:[-*+]|\d+[.)])\s+/.exec(line)
    const text = line.slice(item?.[0].length ?? 0).trim()
    if (inList && (item || /^(?:`[^`]+`|"[^"]+"|“[^”]+”|'[^']+'|\S+)$/.test(text))) {
      const listed = prosePaths(text)
      if (listed.length) {
        paths.push(...listed)
        continue
      }
    }
    inList = false
    for (const clause of text.split(/[.!?;](?=\s|$)|\s+but\s+|\s+and\s+(?=(?:I )?(?:need|must)\b)/i)) {
      if (noNeed.test(clause) || !(needsFiles.test(clause) || neededFiles.test(clause) || needsEdits.test(clause) || outsideScope.test(clause))) continue
      paths.push(...prosePaths(clause))
      inList = true
    }
  }
  return paths.length ? paths : undefined
}

/** Read a structured scope stop or an explicit request for files in the builder's answer. */
export function readMissingFilePaths(answer: string): unknown[] | undefined {
  const reply = readScopeStop(answer)
  let asked: unknown
  if (reply === undefined) {
    asked = proseScopePaths(answer)
  } else {
    if (typeof reply !== 'object' || reply === null || !('action' in reply) || reply.action !== 'missing_allowed_file') return
    const files = 'files' in reply ? reply.files : []
    // An invalid list in a combined request must fail validation with the rest of the paths.
    asked = 'file' in reply ? [reply.file, ...(Array.isArray(files) ? files : [undefined])] : files
  }
  if (!Array.isArray(asked)) return
  const paths = asked.filter(path => !isShotManifestPath(path))
  return paths.length > 0 ? paths : undefined
}

export function readMissingFileRequest(answer: string, folder: string, files: readonly string[], project?: Project): ReturnType<typeof scopeExpansion> | undefined {
  const asked = readMissingFilePaths(answer)
  if (asked === undefined) return
  const request = scopeExpansion(asked, folder, files, project)
  return 'error' in request || request.added.length > 0 ? request : undefined
}

/** The validated paths to add, if any. */
export function missingAllowedFiles(answer: string, folder: string, files: readonly string[]): string[] | undefined {
  const request = readMissingFileRequest(answer, folder, files)
  return request && 'added' in request ? request.added : undefined
}

/** One missing file, for callers that ask for a single path. */
export function missingAllowedFile(answer: string, folder: string, files: readonly string[]): string | undefined {
  const added = missingAllowedFiles(answer, folder, files)
  return added?.length === 1 ? added[0] : undefined
}
