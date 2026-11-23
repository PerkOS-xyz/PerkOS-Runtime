// @vitest-environment jsdom
import { act } from 'react'
import { readFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { builtInThemes, colorTokens, optionalColorTokens, parseColor } from '../src/renderer/public/theme-palette.js'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'

let root
let saveTheme
let stylesheet
const pickerColor = value => '#' + parseColor(value).channels.map(channel => channel.toString(16).padStart(2, '0')).join('')
const editor = () => document.querySelector('.theme-studio-editor')
const sample = () => document.querySelector('.theme-studio-sample')
const button = (label, scope = document) => [...scope.querySelectorAll('button')].find(node => node.textContent === label)
const control = label => [...editor().querySelectorAll('label')].find(node => node.textContent.trim().startsWith(label))
  .querySelector('input, select')

function change(node, value) {
  act(() => {
    const prototype = Object.getPrototypeOf(node)
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

beforeEach(() => {
  stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = readFileSync('src/renderer/src/styles.css', 'utf8')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  saveTheme = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('perkosTheme', {
    themes: builtInThemes,
    getSettingsRevision: () => 0,
    getPreference: () => 'perkos',
    getUseProjectThemes: () => true,
    getSystemTheme: scheme => scheme === 'dark' ? 'perkos' : 'perkos-light',
    getCustomTheme: () => undefined,
    colorTokens: [...colorTokens, ...optionalColorTokens],
    pickerColor,
    serializeColor: (token, value) => token.endsWith('-rgb') ? pickerColor('rgb(' + value + ')') : value,
    saveTheme,
  })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ThemesSection />))
})

afterEach(() => {
  act(() => root.unmount())
  stylesheet.remove()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('updates the board and chat preview in place without changing the app theme or losing focus', () => {
  const node = control('Background')
  node.focus()
  change(node, '#224466')
  expect(sample().style.getPropertyValue('--bg-rgb')).toBe('34, 68, 102')
  expect(sample().textContent).toContain('Review copy')
  expect(sample().textContent).toContain('Chat with Sparky')
  expect(document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('')
  expect(document.activeElement).toBe(node)
  expect(node.closest('label').textContent).toContain('#224466')
})

it('names the failed text/bar pair next to its swatch and blocks save and export', async () => {
  act(() => control('Custom bar color').click())
  const bar = control('Bar color')
  change(bar, '#ffffff')
  const feedback = document.getElementById(bar.getAttribute('aria-describedby'))
  expect(feedback.textContent).toContain('Text on bar (1.000:1)')
  expect(feedback.parentElement.contains(bar)).toBe(true)
  expect(sample().style.getPropertyValue('--bar-fill')).toBe('#FFFFFF')
  expect(button('Save as local theme').disabled).toBe(true)
  expect(button('Export theme').disabled).toBe(true)
  act(() => editor().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(saveTheme).not.toHaveBeenCalled()

  change(bar, '#000000')
  expect(bar.hasAttribute('aria-invalid')).toBe(false)
  await act(async () => button('Save as local theme').click())
  expect(saveTheme).toHaveBeenCalledWith(expect.objectContaining({ colors: expect.objectContaining({ bar: '#000000' }) }),
    expect.any(Function))
})

it('duplicates the template palette and starts a new theme from PerkOS defaults', () => {
  const base = document.querySelector('.theme-entry[aria-label="Base"]')
  act(() => button('More', base).click())
  act(() => button('Duplicate', base).click())
  expect(control('Theme name').value).toBe('Base copy')
  expect(control('Primary').value).toBe('#0000ff')
  expect(control('Background').value).toBe('#0a0b0d')
  expect(document.querySelector('.theme-card[aria-pressed="true"]').textContent).toBe('PerkOS')

  act(() => button('New theme').click())
  expect(control('Theme name').value).toBe('Untitled theme')
  expect(control('Background').value).toBe('#0e0716')
  change(control('Scheme'), 'light')
  expect(control('Background').value).toBe('#fdf9fc')
  change(control('Primary'), '#662244')
  act(() => control('Third stop').click())
  expect(sample().style.getPropertyValue('--brand-gradient')).toBe('linear-gradient(90deg, #EB1B69, #76437B, #EF5B57)')
  change(control('Scheme'), 'dark')
  expect(control('Primary').value).toBe('#662244')
  expect(sample().dataset.themeScheme).toBe('dark')
})

it('duplicates saved v2 inputs, including bar and all three gradient stops', () => {
  const template = {
    version: 2, name: 'Saved template', scheme: 'dark',
    colors: {
      background: '#111', surface: '#222', text: '#fff', primary: '#fd8f50',
      secondary: '#fab46c', success: '#7fd6a3', warning: '#f2c063', danger: '#ff7a6b',
      bar: '#000', gradient: ['#f00', '#0f0', '#00f'],
    },
  }
  window.perkosTheme.themes = { ...builtInThemes, saved: { label: template.name, scheme: template.scheme } }
  window.perkosTheme.getCustomTheme = id => id === 'saved' ? template : undefined
  act(() => root.render(<ThemesSection />))
  const entry = document.querySelector('.theme-entry[aria-label="Saved template"]')
  act(() => button('More', entry).click())
  act(() => button('Duplicate', entry).click())
  expect(control('Theme name').value).toBe('Saved template copy')
  expect(control('Bar color').value).toBe('#000000')
  expect(control('Gradient middle').value).toBe('#00ff00')
  expect(sample().style.getPropertyValue('--brand-gradient')).toBe('linear-gradient(90deg, #FF0000, #00FF00, #0000FF)')
  change(control('Scheme'), 'light')
  expect(control('Background').value).toBe('#111111')
  expect(template.colors.gradient).toEqual(['#f00', '#0f0', '#00f'])
})
