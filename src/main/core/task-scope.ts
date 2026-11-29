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

/**
 * Only a standalone scope stop can request another file for the same task. A builder often says what it
 * looked at first, so the notice also counts when it stands alone on the answer's last line.
 */
export function missingAllowedFile(answer: string, folder: string, files: readonly string[]): string | undefined {
  let reply: unknown
  try { reply = JSON.parse(answer) } catch {
    try { reply = JSON.parse(answer.trim().split('\n').at(-1)!) } catch { return }
  }
  if (typeof reply !== 'object' || reply === null || Object.keys(reply).length !== 2
    || !('action' in reply) || reply.action !== 'missing_allowed_file' || !('file' in reply)
    || typeof reply.file !== 'string' || !safePath(reply.file) || files.includes(reply.file)) return
  const path = reply.file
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
