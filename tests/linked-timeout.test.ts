import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { REACH_CALLS } from '../src/shared/linked-timeout'

it('lists exactly the API methods that call withLinkReach', () => {
  const text = readFileSync(new URL('../src/main/api.ts', import.meta.url), 'utf8')
  const api = ts.createSourceFile('api.ts', text, ts.ScriptTarget.Latest)
  const methods = new Set<string>()
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'withLinkReach') {
      const [method] = node.arguments
      if (method === undefined || !ts.isStringLiteralLike(method)) {
        throw new Error(`Expected a literal method name in ${node.getText(api)}`)
      }
      methods.add(method.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(api)
  expect(REACH_CALLS).toEqual(methods)
})
