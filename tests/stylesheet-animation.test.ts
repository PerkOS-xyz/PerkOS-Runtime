// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { list, parse } from 'postcss'
import { expect, it } from 'vitest'

const stylesheet = readFileSync('src/renderer/src/styles.css', 'utf8')

it.each(['.msg', '.msg-row'])('%s releases its entrance animation after it finishes', selector => {
  const animations: string[] = []
  parse(stylesheet).walkRules(selector, rule => {
    rule.walkDecls('animation', decl => { animations.push(decl.value) })
  })

  expect(animations).toEqual(['rise 320ms ease backwards'])
})

it('only animates running pulses in the last message row', () => {
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <div class="transcript">
      <div class="msg-row"><i id="older" class="sparky-pulse" data-state="running"></i></div>
      <div class="msg-row">
        <i id="latest" class="sparky-pulse" data-state="running"></i>
        <i id="queued" class="sparky-pulse" data-state="queued"></i>
      </div>
      <div class="notice error"></div>
    </div>
    <div class="msg-row"><i id="outside" class="sparky-pulse" data-state="running"></i></div>
  `
  const style = document.createElement('style')
  style.textContent = stylesheet
  fixture.append(style)
  document.body.append(fixture)

  try {
    const animationName = (id: string) => getComputedStyle(fixture.querySelector(`#${id}`)!).animationName

    expect(animationName('latest')).toBe('tool-pulse')
    expect(animationName('older')).toBe('none')
    expect(animationName('queued')).toBe('none')
    expect(animationName('outside')).toBe('none')

    const reply = document.createElement('div')
    reply.className = 'msg user'
    fixture.querySelector('.notice')!.before(reply)
    expect(animationName('latest')).toBe('none')
  } finally {
    fixture.remove()
  }
})

it('never animates box-shadow in an infinite CSS animation', () => {
  const css = parse(stylesheet)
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
