import ts from 'typescript'
import type { Project, Task } from '../../shared/contract'
import { git } from './git'
import { readMissingFilePaths, scopeExpansion, scopePath, scopePathList, scopeSource, taskScope, validateScopePaths } from './task-scope'

const identifier = /^[a-z_$][\w$]*$/i
const qualifiedName = /^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*$/i
const distinctive = /[_$]|[a-z\d][A-Z]/
const eventName = /^[\w$-]+(?:[/:][\w$-]+)+$/
const eventMethods = new Set(['on', 'once', 'off', 'emit', 'addListener', 'removeListener', 'addEventListener', 'removeEventListener', 'dispatchEvent'])
type ScopeTask = Pick<Task, 'name' | 'prompt' | 'acceptance' | 'files'>

function taskNames(task: ScopeTask): Set<string> {
  const names = new Set<string>()
  for (const field of [task.name, task.prompt, task.acceptance]) {
    if (!field) continue
    // A slash or colon in a code name can denote an event. Keep file paths and URLs out.
    const text = field.replace(/^\s*(?:\*\*)?Files:(?:\*\*)?[ \t].*$/gim, '')
    for (const [token] of text.matchAll(/[\w$./:@-]+/g)) {
      const name = token.replace(/\.+$/, '')
      if (eventName.test(name)) names.add(name)
      if (qualifiedName.test(name)) {
        const member = name.split('.').at(-1)!
        if (distinctive.test(member)) names.add(member)
      }
    }
    for (const match of text.matchAll(/[\x60"']([\w$.]+)[\x60"']|(?<![\w$])([a-zA-Z_$][\w$]*)\(|\b(?:interface|type|class|enum) ([A-Z][\w$]*)\b/g)) {
      const name = (match[1] ?? match[2] ?? match[3]!).split('.').at(-1)!
      if (identifier.test(name)) names.add(name)
    }
  }
  if ([...names].some(name => eventName.test(name))) {
    for (const method of eventMethods) names.delete(method)
  }
  return names
}

function pattern(name: string, letters: string): string {
  const escaped = name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
  const word = letters + (eventName.test(name) ? '_$/:-' : '_$')
  return '(^|[^' + word + '])' + escaped + '($|[^' + word + '])'
}

function fileNames(path: string, code: string, anchors: RegExp[], names: Set<string>): void {
  const parsed = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true)
  // Use declarations and calls tied to the task's names when the file contains them.
  const related = (node: ts.Node): boolean => anchors.length === 0 || anchors.some(anchor => anchor.test(node.getText(parsed)))
  const imports = new Map<string, string>()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const entry of bindings.elements) imports.set(entry.name.text, (entry.propertyName ?? entry.name).text)
    }
  }
  function binding(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) names.add(name.text)
    else for (const element of name.elements) if (ts.isBindingElement(element)) binding(element.name)
  }
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && eventName.test(node.text)
      && !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent) && related(node)) names.add(node.text)
    if (ts.isExportSpecifier(node) && related(node)) {
      names.add(node.name.text)
      if (node.propertyName) names.add(node.propertyName.text)
    }
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          if (related(declaration)) binding(declaration.name)
        }
      } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)
        || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name && related(node)) names.add(node.name.text)
    }
    if (ts.isCallExpression(node)) {
      const target = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
      if (ts.isIdentifier(target) && !eventMethods.has(target.text)) {
        const imported = ts.isIdentifier(node.expression) ? imports.get(target.text) : undefined
        const relatedCall = related(node.expression) || node.arguments.some(argument =>
          !ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument) && related(argument))
        if ((imported !== undefined || distinctive.test(target.text)) && relatedCall) names.add(imported ?? target.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
}

/** Search the pinned main tree once, then include tests linked to the matching source files. */
async function migrationMatches(
  folder: string, main: string, task: ScopeTask, seeds: string[], signal: AbortSignal,
): Promise<string[] | undefined> {
  const explicit = taskNames(task)
  const anchors = [...explicit].map(name => new RegExp(pattern(name, 'a-zA-Z0-9')))
  const names = new Set(explicit)
  for (const path of seeds) {
    if (!scopeSource.test(path)) continue
    const file = await git(folder, ['show', main + ':' + path], undefined, signal)
    signal.throwIfAborted()
    if (file.code !== 0 && file.code !== 128) return
    if (file.code === 0) fileNames(path, file.stdout, anchors.filter(anchor => anchor.test(file.stdout)), names)
  }
  if (names.size === 0) return []
  const patterns = [...names].flatMap(name => ['-e', pattern(name, '[:alnum:]')])
  const found = await git(folder, ['grep', '-I', '-l', '-z', '--no-textconv', '-E', ...patterns, main, '--'], 20_000, signal)
  signal.throwIfAborted()
  if (found.code !== 0 && found.code !== 1) return
  const prefix = main + ':'
  const paths = found.stdout.split('\0').filter(entry => entry.startsWith(prefix))
    .map(entry => entry.slice(prefix.length)).filter(path => scopePath(folder, path) !== undefined)
  const matches = new Set(paths)
  const linked = taskScope(folder, { testsOnly: true })(paths).filter(path => !matches.has(path))
  if (linked.length > 0) {
    const tracked = await git(folder, ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', main, '--', ...linked], undefined, signal)
    signal.throwIfAborted()
    if (tracked.code !== 0) return
    for (const path of tracked.stdout.split('\0')) if (path) matches.add(path)
  }
  return [...matches].sort()
}

export async function searchBuilderScope(
  answer: string, task: ScopeTask, folder: string, main: string | undefined, project: Project, signal: AbortSignal,
): Promise<ReturnType<typeof scopeExpansion> | undefined> {
  const asked = readMissingFilePaths(answer)
  if (asked === undefined) return
  const checked = validateScopePaths(asked, folder, project)
  if ('error' in checked) return checked
  const current = new Set(task.files)
  if (checked.paths.every(path => current.has(path))) return
  const matches = main === undefined ? [] : await migrationMatches(folder, main, task, checked.paths, signal)
  if (matches === undefined) return { error: 'Main could not be searched for related files. Requested paths are ' + scopePathList(checked.paths) + '.' }
  const proposed = [...new Set([...checked.paths, ...matches])].filter(path => !current.has(path))
  return scopeExpansion(proposed, folder, task.files ?? [], project)
}
