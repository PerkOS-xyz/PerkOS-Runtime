import { useEffect, useState, useSyncExternalStore } from 'react'
import { parseThemeTemplateFile } from '../../shared/theme-template-file'
import { validateThemeTemplateImage } from '../../shared/theme-template-images'
import type { ThemeTemplate, ThemeTemplateImage } from '../../shared/themes'

export async function prepareSavedTemplate(theme: ThemeTemplate) {
  const template = await parseThemeTemplateFile(JSON.stringify(theme)) as ThemeTemplate
  const hashes = new Map<ThemeTemplateImage, string>()
  for (const image of [template.logo, template.sparky, template.networkHeader?.logo]) {
    if (!image) continue
    const bytes = Uint8Array.from(atob(image.base64), char => char.charCodeAt(0))
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    hashes.set(image, Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''))
  }
  return { template, hashes }
}

export function useThemeImage(image: ThemeTemplateImage | undefined): string | undefined {
  const [ready, setReady] = useState<{ image: ThemeTemplateImage; url: string }>()
  useEffect(() => {
    if (!image) return
    let cancelled = false
    let url: string | undefined
    void validateThemeTemplateImage(image, async blob => {
      const bitmap = await createImageBitmap(blob)
      try {
        const { width, height } = bitmap
        if (width < 1 || height < 1 || width > 1024 || height > 1024) throw new Error('Invalid theme image size.')
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
        url = canvas.toDataURL('image/png')
        return { width, height }
      } finally {
        bitmap.close()
      }
    }).then(() => {
      if (cancelled || !url) return
      setReady({ image, url })
    }).catch(() => {
      // An unavailable or invalid image leaves the default artwork in place.
    })
    return () => {
      cancelled = true
    }
  }, [image])
  return ready?.image === image ? ready?.url : undefined
}

export function onThemeChange(listener: () => void): () => void {
  window.addEventListener('perkos:theme-change', listener)
  return () => window.removeEventListener('perkos:theme-change', listener)
}

function currentRevision(): number {
  return window.perkosTheme?.getRevision() ?? 0
}

export function useThemeRevision(): number {
  return useSyncExternalStore(onThemeChange, currentRevision, () => 0)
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
