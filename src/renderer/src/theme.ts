import { useSyncExternalStore } from 'react'

export function onThemeChange(listener: () => void): () => void {
  window.addEventListener('perkos:theme-change', listener)
  return () => window.removeEventListener('perkos:theme-change', listener)
}

function currentTheme(): string | undefined {
  return document.documentElement.dataset.theme
}

export function useThemeId(): string | undefined {
  return useSyncExternalStore(onThemeChange, currentTheme, () => undefined)
}

/** Resolve custom properties for consumers that cannot accept CSS var() values. */
export function readTheme(element = typeof document === 'undefined' ? undefined : document.documentElement) {
  const style = element?.ownerDocument.defaultView?.getComputedStyle(element)
  const values = new Map<string, string>()
  return (token: string): string => {
    const cached = values.get(token)
    if (cached !== undefined) return cached
    const value = style?.getPropertyValue(token).trim() ?? ''
    values.set(token, value)
    return value
  }
}

export function withAlpha(color: string, alpha: number): string {
  return `rgb(from ${color} r g b / ${alpha})`
}

export function hueColor(hue: number | string, saturationAndLightness: string, alpha: number): string {
  return `hsla(${hue}, ${saturationAndLightness}, ${alpha})`
}

/** QRCode accepts hex values, so convert the resolved CSS color to sRGB bytes. */
export function hexColor(color: string): string | undefined {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d')
  if (context === null || !CSS.supports('color', color)) return undefined
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  return '#' + Array.from(context.getImageData(0, 0, 1, 1).data, byte => byte.toString(16).padStart(2, '0')).join('')
}
