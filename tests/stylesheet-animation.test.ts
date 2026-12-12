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

it('only animates the Home voice glow during a response or voice interaction', () => {
  const fixture = document.createElement('div')
  fixture.innerHTML = '<div class="home-sparky-face" data-live="false" data-talk="off"><i class="home-sparky-glow"></i></div>'
  const style = document.createElement('style')
  style.textContent = stylesheet
  fixture.append(style)
  document.body.append(fixture)

  try {
    const face = fixture.querySelector<HTMLElement>('.home-sparky-face')!
    const glow = fixture.querySelector<HTMLElement>('.home-sparky-glow')!
    const animation = () => getComputedStyle(glow).animation

    expect(animation()).not.toContain('infinite')
    face.dataset.live = 'true'
    expect(animation()).toContain('hero-breathe')
    face.dataset.live = 'false'
    for (const phase of ['listening', 'answering', 'speaking']) {
      face.dataset.talk = phase
      expect(animation()).toContain('hero-breathe')
    }
    face.dataset.talk = 'off'
    expect(animation()).not.toContain('infinite')
  } finally {
    fixture.remove()
  }
})

it('stops the Home glow and voice wave when reduced motion is preferred', () => {
  const css = parse(stylesheet)
  // Apply the matching media blocks explicitly because jsdom does not resolve the system motion preference.
  css.walkAtRules('media', rule => {
    if (rule.params === '(prefers-reduced-motion: reduce)' && rule.nodes !== undefined) rule.replaceWith(...rule.nodes)
  })

  const fixture = document.createElement('div')
  fixture.innerHTML = '<div class="home-sparky-face" data-talk="speaking"><i class="home-sparky-glow"></i></div>'
    + '<div class="home-sparky-wave"><i></i></div>'
  const style = document.createElement('style')
  style.textContent = css.toString()
  fixture.append(style)
  document.body.append(fixture)

  try {
    for (const selector of ['.home-sparky-glow', '.home-sparky-wave i']) {
      const { animation, animationName } = getComputedStyle(fixture.querySelector(selector)!)
      expect([animation, animationName]).toContain('none')
    }
  } finally {
    fixture.remove()
  }
})

it('animates project Sparky only while a response or job is active', () => {
  const css = parse(stylesheet)
  css.walkRules(rule => {
    if (rule.selector.includes('.sparky-chip')) {
      // jsdom cannot measure pseudo-elements. Give the status dot an equivalent element.
      rule.selector = rule.selector.replaceAll('::before', ' .fixture-status-dot')
    }
  })
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <section class="sparky-panel">
      <div class="sparky-orb" data-phase="listening">
        <span class="sparky-orb-halo"></span>
        <span class="sparky-orb-ring-layer sparky-orb-marks-layer"></span>
        <span class="sparky-orb-ring-layer sparky-orb-job-layer"></span>
      </div>
      <span class="sparky-chip" data-phase="listening"><i class="fixture-status-dot"></i>Listening</span>
    </section>
    <button class="desk-rail desk-rail-sparky"><span class="desk-rail-orb"></span><b class="desk-rail-count">2</b></button>
  `
  const style = document.createElement('style')
  style.textContent = css.toString()
  fixture.append(style)
  document.body.append(fixture)

  try {
    const orb = fixture.querySelector<HTMLElement>('.sparky-orb')!
    const chip = fixture.querySelector<HTMLElement>('.sparky-chip')!
    const animation = (selector: string) => getComputedStyle(fixture.querySelector(selector)!).animation
    const halo = '.sparky-orb-halo', marks = '.sparky-orb-marks-layer', dot = '.fixture-status-dot'
    for (const selector of [halo, marks, dot, '.desk-rail-orb']) expect(animation(selector)).not.toContain('infinite')

    for (const phase of ['thinking', 'acting', 'speaking']) {
      orb.dataset.phase = phase
      chip.dataset.phase = phase
      expect(animation(halo)).toContain('orb-breathe')
      expect(animation(marks)).toContain('spin')
      expect(animation(dot)).toContain('tool-pulse')
      expect(animation('.desk-rail-orb')).not.toContain('infinite')
    }

    orb.dataset.job = 'open'
    expect(animation('.sparky-orb-job-layer')).toContain('orb-job')
    orb.dataset.job = 'known'
    expect(animation('.sparky-orb-job-layer')).not.toContain('infinite')
    delete orb.dataset.job
    orb.dataset.phase = 'listening'
    chip.dataset.phase = 'listening'
    for (const selector of [halo, marks, dot]) expect(animation(selector)).not.toContain('infinite')
  } finally {
    fixture.remove()
  }
})

it('keeps the introductory Home composer glow still', () => {
  const animations: string[] = []
  parse(stylesheet).walkRules(rule => {
    if (rule.selector.includes(".home[data-alone='true'] .composer-box") && rule.selector.includes('::before')) {
      rule.walkDecls(/^animation(?:-|$)/, decl => { animations.push(decl.value) })
    }
  })
  expect(animations).toEqual([])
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
