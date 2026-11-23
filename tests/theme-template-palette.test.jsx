import { expect, it } from 'vitest'
import {
  colorTokens, compileThemeTemplate, cssTokens, optionalColorTokens, parseTheme, styleTokens, validateTheme,
} from '../src/renderer/public/theme-palette.js'

const dark = {
  version: 2, name: '  Studio  ', scheme: 'dark',
  colors: {
    background: '#111', surface: 'rgb(32, 32, 32)', text: '#fff',
    primary: '#0000ff', secondary: '#272', success: '#030',
    warning: '#430', danger: '#500', bar: '#181818',
    gradient: ['#123', '#abcdef', '#456'],
  },
}
const light = {
  ...dark, scheme: 'light',
  colors: {
    background: '#fff', surface: '#eee', text: '#000',
    primary: '#fe0', secondary: '#cff', success: '#efe', warning: '#ffc', danger: '#fee',
  },
}

const channels = hex => hex.match(/[\da-f]{2}/gi).map(value => parseInt(value, 16))
function luminance(rgb) {
  return rgb.reduce((sum, value, i) => {
    const srgb = value / 255
    return sum + [0.2126, 0.7152, 0.0722][i] * (srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4)
  }, 0)
}
function ratio(ink, fill) {
  const [low, high] = [luminance(ink), luminance(fill)].sort((a, b) => a - b)
  return (high + 0.05) / (low + 0.05)
}
const composite = (ink, fill, opacity) => fill.map((value, i) => Math.round(value + (ink[i] - value) * opacity))

it('normalizes and deterministically derives the full palette over the scheme defaults', () => {
  const compiled = compileThemeTemplate(dark)
  expect(compiled).toEqual(compileThemeTemplate(JSON.parse(JSON.stringify(dark))))
  expect(compiled.name).toBe('Studio')
  expect(compiled.tokens).toMatchObject({
    '--bg-rgb': '#111111',
    '--surface-rgb': '#202020',
    '--surface-hover-rgb': '#323232',
    '--text': '#FFFFFF',
    '--line': '#585858',
    '--line-strong': '#797979',
    '--bar-button-line': '#797979',
    '--accent-fill': '#0000FF',
    '--bar-fill': '#181818',
    '--brand-gradient': 'linear-gradient(90deg, #112233, #ABCDEF, #445566)',
    '--logo-start-rgb': '#112233',
    '--logo-end-rgb': '#445566',
  })
  const defaults = new Set([...styleTokens, '--canvas-overlay'])
  expect(Object.keys(compiled.tokens).sort()).toEqual(
    [...colorTokens, ...optionalColorTokens, '--brand-gradient'].filter(token => !defaults.has(token)).sort(),
  )
  expect(validateTheme(compiled)).toEqual(compiled)
  expect(cssTokens(dark)).toEqual(cssTokens(compiled))
  expect(cssTokens(dark)['--bg-rgb']).toBe('17, 17, 17')
  expect(compileThemeTemplate(light).tokens).toMatchObject({
    '--bar-fill': '#EEEEEE',
    '--brand-gradient': 'linear-gradient(90deg, #FFEE00, #FFEE00)',
  })
})

it.each([dark, light])('checks text, status and accent contrast in the $scheme scheme', template => {
  const { tokens } = compileThemeTemplate(template)
  const rgb = role => channels(tokens[`--${role}`])
  const check = (ink, fill, minimum = 4.5) => expect(ratio(rgb(ink), fill), ink).toBeGreaterThanOrEqual(minimum)
  for (const fill of ['bg-rgb', 'surface-rgb', 'surface-hover-rgb', 'bg-raised-rgb', 'bar-fill', 'popover-bg', 'terminal-bg']) {
    for (const ink of ['text', 'text-muted', 'text-faint', 'ember-rgb', 'ember-soft-rgb', 'ok-rgb', 'warn-rgb', 'danger-rgb']) {
      check(ink, rgb(fill))
    }
    check('ember-soft-rgb', rgb(fill), 3)
  }
  check('text-muted-surface-2', rgb('surface-hover-rgb'))
  check('code-text', rgb('surface-rgb'))
  check('code-keyword', rgb('surface-rgb'))
  for (const [ink, fill, opacity] of [
    ['ember-rgb', 'surface-rgb', 0.08],
    ['ok-rgb', 'surface-rgb', 0.12],
    ['warn-rgb', 'surface-rgb', 0.26],
    ['danger-rgb', 'surface-rgb', 0.12],
  ]) {
    check(ink, composite(rgb(ink), rgb(fill), opacity))
  }
  check('text-muted', composite(rgb('ember-rgb'), rgb('bg-rgb'), 0.12))
  check('text', composite(rgb('sparky-rgb'), rgb('bar-fill'), 0.08))
  expect(tokens['--ember-rgb']).not.toBe(tokens['--accent-fill'])
  for (const [ink, fill] of [
    ['accent-fill-ink', 'accent-fill'], ['primary-ink', 'accent-fill'],
    ['team-picker-ink', 'ember-soft-rgb'], ['stop-ink', 'danger-rgb'],
  ]) {
    check(ink, rgb(fill))
    expect(tokens[`--${ink}`]).toBe(ratio([0, 0, 0], rgb(fill)) >= ratio([255, 255, 255], rgb(fill)) ? '#000000' : '#FFFFFF')
  }
})

it('walks muted ink back toward text when the bar has tight contrast', () => {
  const { tokens } = compileThemeTemplate({
    ...dark,
    colors: { ...dark.colors, bar: '#696969' },
  })
  expect(tokens['--text-muted']).not.toBe('#C7C7C7')
  expect(ratio(channels(tokens['--text-muted']), channels(tokens['--bar-fill']))).toBeGreaterThanOrEqual(4.5)
})

it.each([
  [{ text: '#222' }, /Text needs 4\.5:1 contrast on background \(1\./],
  [{ bar: '#eee' }, /Text needs 4\.5:1 contrast on bar/],
  [{ success: 'rgba(0, 0, 0, .5)' }, /opaque color for success/],
  [{ warning: undefined }, /opaque color for warning/],
  [{ gradient: ['#123'] }, /two or three gradient stops/],
])('rejects invalid swatches or required pairs (%j)', (colors, message) => {
  expect(() => compileThemeTemplate({ ...dark, colors: { ...dark.colors, ...colors } })).toThrow(message)
})

it.each([
  [{}, {}],
  [
    { '--text': '#abc', '--bg-rgb': 'rgb(8, 9, 10)', '--radius': '6px', '--font-display': "'Archivo Black', sans-serif" },
    { '--text': '#abc', '--bg-rgb': '8, 9, 10', '--radius': '6px', '--font-display': "'Archivo Black', sans-serif" },
  ],
  [
    { '--line': 'rgba(1, 2, 3, .5)', '--radius': '4px', '--outline-weight': '2px', '--brand-gradient': 'linear-gradient(90deg, #abc, #def)' },
    { '--line': 'rgba(1, 2, 3, .5)', '--radius': '4px', '--outline-weight': '2px', '--brand-gradient': 'linear-gradient(90deg, #abc, #def)', '--control-radius': 'var(--radius)' },
  ],
])('preserves legacy palette tokens and CSS output (%j)', (tokens, expectedCss) => {
  const legacy = { version: 1, name: 'Legacy', scheme: 'light', tokens }
  const json = JSON.stringify(legacy)
  const parsed = parseTheme(json, Buffer.byteLength(json))
  expect(parsed).toEqual(legacy)
  expect(cssTokens(parsed)).toEqual(expectedCss)
})
