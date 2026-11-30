import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { protectedPath } from './task-files'

const source = /\.[cm]?[jt]sx?$/i
const test = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i
const ignored = new Set(['.agents', '.aws', '.codex', 'node_modules', 'vendor', 'dist', 'out', 'coverage'])

function safePath(path: string): boolean {
  return path.length <= 300 && path.trim() === path && !/[:\\\x00-\x1f\x7f]/.test(path)
    && !path.split('/').some(part => !part || part === '.' || part === '..' || ignored.has(part)) && !protectedPath(path)
}

function stem(path: string): string {
  return basename(path).replace(source, '').replace(/\.(?:test|spec)$/, '')
}

/** Build a file-scope expander for one draft or split. Model paths seed the scan. */
export function taskScope(folder: string | undefined): (files: string[]) => string[] {
  const imports = new Map<string, Set<string>>()
  const exports = new Map<string, Set<string>>()
  const tests = new Set<string>()
  let indexed = false

  function index(root: string): void {
    const defaults = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }
    const resolver = (options: ts.CompilerOptions) => ({
      options, cache: ts.createModuleResolutionCache(root, path => path, options),
    })
    function walk(directory: string, inherited: ReturnType<typeof resolver>): void {
      let entries
      try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
      const config = entries.find(entry => entry.isFile() && entry.name === 'tsconfig.json')
      const parsedConfig = config && ts.getParsedCommandLineOfConfigFile(join(directory, config.name), {}, {
        ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => {},
      })
      const { options, cache } = parsedConfig ? resolver({ ...defaults, ...parsedConfig.options }) : inherited
      for (const entry of entries) {
        const full = join(directory, entry.name)
        const path = relative(root, full).split(sep).join('/')
        if (!safePath(path)) continue
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.')) walk(full, { options, cache })
          continue
        }
        if (!entry.isFile() || !source.test(path)) continue
        if (test.test(path)) tests.add(path)
        let code: string
        try { code = readFileSync(full, 'utf8') } catch { continue }
        const parsed = ts.createSourceFile(full, code, ts.ScriptTarget.Latest, true)
        function add(specifier: ts.Node | undefined, graph: Map<string, Set<string>>): void {
          if (!specifier || !ts.isStringLiteralLike(specifier)
            || (!specifier.text.startsWith('.') && !options.paths && !options.baseUrl)) return
          const resolved = ts.resolveModuleName(specifier.text, full, options, ts.sys, cache).resolvedModule
          if (!resolved) return
          const dependency = relative(root, resolved.resolvedFileName).split(sep).join('/')
          if (!safePath(dependency)) return
          const users = graph.get(dependency) ?? new Set<string>()
          users.add(path)
          graph.set(dependency, users)
        }
        function visit(node: ts.Node): void {
          if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, imports)
          if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, exports)
          if (ts.isExternalModuleReference(node)) add(node.expression, imports)
          if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, imports)
          if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0], imports)
          ts.forEachChild(node, visit)
        }
        visit(parsed)
      }
    }
    walk(root, resolver(defaults))
  }

  return files => {
    if (!folder || !files.some(path => safePath(path) && source.test(path))) return files
    if (!indexed) {
      index(resolve(folder))
      indexed = true
    }
    const scope = new Set(files)
    const modules = new Set(files)
    for (const path of modules) {
      for (const barrel of exports.get(path) ?? []) {
        modules.add(barrel)
        scope.add(barrel)
      }
      for (const importer of imports.get(path) ?? []) scope.add(importer)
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
    // A builder often says what it looked at first: the notice also counts when it stands alone on the last line.
    const last = answer.trim().split('\n').at(-1)?.trim()
    if (!last?.startsWith('{')) return
    try { return JSON.parse(last) } catch { return undefined }
  }
}

/** A path inside the folder that is a file, or a new file in a folder that exists, never through a link. */
function scopePath(folder: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || !safePath(path)) return
  const root = resolve(folder)
  let current = resolve(root, path)
  let leaf = true
  let existing = false
  while (current !== root) {
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || (leaf ? !stat.isFile() : !stat.isDirectory())) return
      existing = true
    } catch (error) {
      if (existing || (error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    current = dirname(current)
    leaf = false
  }
  return path
}

function prosePaths(text: string): string[] {
  const pathLike = /[/\\]|\.[\p{L}\p{N}_-]+(?:$|:)|^(?:README|LICENSE|Makefile|Dockerfile|Gemfile|Rakefile|Procfile)$/iu
  const tokens = /`([^`\r\n]+)`|"([^"\r\n]+)"|“([^”\r\n]+)”|(?<!\w)'([^'\r\n]+)'|[^\s`"“”'()\[\]{},;!?<>*]+/g
  return Array.from(text.matchAll(tokens), ([token, code, double, curly, single]) => code ?? double ?? curly ?? single ?? token.replace(/\.$/, ''))
    .filter(path => pathLike.test(path))
}

/** Keep safe suggested files available when an unscoped task gets a file-scope retry. */
export function suggestedScopeFiles(prompt: string, folder: string): string[] {
  const line = /^[ \t]*(?:\*\*)?Files:(?:\*\*)?[ \t]*(.*)$/im.exec(prompt)?.[1]
  return line === undefined ? [] : prosePaths(line).map(path => scopePath(folder, path)).filter(path => path !== undefined)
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
export function readMissingFileRequest(answer: string, folder: string, files: readonly string[]): { added: string[] } | { error: string } | undefined {
  const reply = readScopeStop(answer)
  let asked: unknown
  if (reply === undefined) {
    asked = proseScopePaths(answer)
  } else {
    if (typeof reply !== 'object' || reply === null || Object.keys(reply).length !== 2
      || !('action' in reply) || reply.action !== 'missing_allowed_file') return
    asked = 'files' in reply ? reply.files : 'file' in reply ? [reply.file] : undefined
  }
  if (!Array.isArray(asked) || asked.length === 0) return
  if (asked.length > MOST_SCOPE_FILES) return { error: `The builder requested more than ${MOST_SCOPE_FILES} files. Review the requested file scope.` }
  const paths = asked.map(path => scopePath(folder, path))
  if (paths.some(path => path === undefined)) return { error: 'The builder requested an invalid file path. Review the requested file scope.' }
  const added = [...new Set(paths as string[])].filter(path => !files.includes(path))
  return added.length ? { added } : undefined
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
