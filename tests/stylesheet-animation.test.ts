import { readFileSync } from 'node:fs'
import { list, parse } from 'postcss'
import { expect, it } from 'vitest'

it('never animates box-shadow in an infinite CSS animation', () => {
  const css = parse(readFileSync('src/renderer/src/styles.css', 'utf8'))
  const shadowKeyframes = new Set<string>()
  css.walkAtRules(/^(?:-webkit-)?keyframes$/i, rule => {
    rule.walkDecls(/^(?:-webkit-)?box-shadow$/i, () => {
      shadowKeyframes.add(rule.params.replace(/^['"]|['"]$/g, ''))
    })
  })

  const violations: string[] = []
  css.walkRules(rule => {
    let names: string[] = []
    let counts: string[] = []
    rule.walkDecls(/^(?:-webkit-)?animation(?:-name|-iteration-count)?$/i, decl => {
      const values = list.comma(decl.value)
      switch (decl.prop.toLowerCase().replace(/^-webkit-/, '')) {
        case 'animation':
          names = values.map(value => list.space(value).find(word => shadowKeyframes.has(word.replace(/^['"]|['"]$/g, ''))) ?? '')
          counts = values.map(value => list.space(value).some(word => word.toLowerCase() === 'infinite') ? 'infinite' : '1')
          break
        case 'animation-name':
          names = values
          break
        case 'animation-iteration-count':
          counts = values
          break
      }
    })
    names.forEach((name, index) => {
      const keyframes = name.replace(/^['"]|['"]$/g, '')
      if (shadowKeyframes.has(keyframes) && counts[index % counts.length]?.toLowerCase() === 'infinite') {
        violations.push(`${rule.selector}: ${keyframes}`)
      }
    })
  })

  expect(violations).toEqual([])
})
