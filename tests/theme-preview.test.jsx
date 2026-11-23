// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { builtInThemes } from '../src/renderer/public/theme-palette.js'
import { ThemePreview } from '../src/renderer/src/ThemePreview'

const css = readFileSync('src/renderer/src/styles.css', 'utf8')
const brandGradient = 'linear-gradient(90deg, #112233, #445566, #778899)'
const brandedTheme = {
  ...builtInThemes.base.palette,
  tokens: {
    ...builtInThemes.base.palette.tokens,
    '--bar-fill': '#abcdef',
    '--brand-gradient': brandGradient,
  },
}

it('displays a validated template image as a rasterized data URL', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const close = vi.fn()
  const dataUrl = 'data:image/png;base64,cG5n'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close }))
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() })
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(dataUrl)
  const svg = '<svg viewBox="0 0 2 2"><rect width="2" height="2"/></svg>'
  const theme = {
    version: 2, name: 'Studio', scheme: 'dark',
    colors: {
      background: '#111', surface: '#222', text: '#fff', primary: '#369',
      secondary: '#379', success: '#383', warning: '#970', danger: '#a33',
    },
    logo: { mime: 'image/svg+xml', base64: btoa(svg) },
  }
  try {
    await act(async () => root.render(<ThemePreview theme={theme} />))
    expect(host.querySelector('img')?.getAttribute('src')).toBe(dataUrl)
    expect(encode).toHaveBeenCalledWith('image/png')
    expect(close).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    context.mockRestore()
    encode.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['with brand fields', brandedTheme, 'rgb(171, 205, 239)', 'linear-gradient(90deg, rgb(17, 34, 51), rgb(68, 85, 102), rgb(119, 136, 153))'],
  ['without brand fields', undefined, 'rgb(50, 53, 61)', 'linear-gradient(90deg, rgb(0, 0, 255), rgb(0, 0, 255))'],
])('renders the preview %s', (_, theme, barColor, logoGradient) => {
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = css
  const host = document.body.appendChild(document.createElement('div'))
  host.style.setProperty('--bar-fill', '#fedcba')
  host.style.setProperty('--brand-gradient', 'linear-gradient(90deg, #000, #fff)')
  host.innerHTML = renderToStaticMarkup(<ThemePreview id={theme ? undefined : 'base'} theme={theme} />)
  try {
    expect(getComputedStyle(host.querySelector('.theme-preview-rail')).backgroundColor).toBe(barColor)
    expect(getComputedStyle(host.querySelector('.theme-preview-topbar')).backgroundColor).toBe(barColor)
    expect(getComputedStyle(host.querySelector('.theme-preview-logo')).backgroundImage).toBe(logoGradient)
  } finally {
    host.remove()
    style.remove()
  }
})
