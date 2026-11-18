import { resolve, sep } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('uses catalogued event names throughout the main-process journal writers', () => {
  const config = ts.readConfigFile('tsconfig.node.json', ts.sys.readFile)
  const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, '.')
  const main = resolve('src/main') + sep
  const program = ts.createProgram(fileNames.filter(file => resolve(file).startsWith(main)), options)
  const checker = program.getTypeChecker()
  const catalog = program.getSourceFiles().find(file => resolve(file.fileName) === resolve('src/shared/journal-events.ts'))!
  const eventAlias = catalog.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === 'JournalEvent')!
  const eventType = checker.getTypeAtLocation(eventAlias)
  const unknown: string[] = []
  let writers = 0

  for (const file of program.getSourceFiles()) {
    if (!resolve(file.fileName).startsWith(main)) continue
    function check(argument: ts.Expression | undefined, node: ts.Node): void {
      writers++
      const type = argument && checker.getTypeAtLocation(argument)
      if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never) || !checker.isTypeAssignableTo(type, eventType)) {
        unknown.push(`${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${argument?.getText()}`)
      }
    }
    function visit(node: ts.Node): void {
      if (ts.isSatisfiesExpression(node) && node.type.getText() === 'JournalEvent') check(node.expression, node)
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node)?.declaration
        const index = signature?.parameters.findIndex(param => ts.isParameter(param) && param.type?.getText() === 'JournalEvent') ?? -1
        if (index >= 0) check(node.arguments[index], node)
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }

  expect(writers).toBeGreaterThan(70)
  expect(unknown).toEqual([])
}, 20_000)
