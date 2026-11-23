import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_THEME_TEMPLATE_BYTES, parseThemeTemplateFile } from '../src/shared/theme-template-file'
import { MAX_THEME_IMAGE_BYTES } from '../src/shared/theme-template-images'

const template = {
  version: 2, name: '  Studio  ', scheme: 'dark',
  colors: {
    background: '#111', surface: '#222', text: '#fff', primary: '#369',
    secondary: '#379', success: '#383', warning: '#970', danger: '#a33',
    bar: '#181818', gradient: ['#123', '#456'],
  },
}
const png = {
  mime: 'image/png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8wwACLGCSAQANBAECv1AVswAAAABJRU5ErkJggg==',
}
const jpeg = {
  mime: 'image/jpeg',
  base64: '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z',
}
const webp = {
  mime: 'image/webp',
  base64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
}
const svg = (markup: string) => ({ mime: 'image/svg+xml', base64: Buffer.from(markup).toString('base64') })
const drawing = svg('<svg viewBox="0 0 2 2"><g fill="#efe"><path d="M0 0 L2 0 L2 2Z"/></g></svg>')
const fileWith = (logo: unknown) => JSON.stringify({ ...template, logo })

afterEach(() => vi.unstubAllGlobals())

describe('portable theme files', () => {
  it('reads all image slots and rasterizes validated SVG through the bitmap decoder', async () => {
    const close = vi.fn()
    const decode = vi.fn(async (blob: Blob) => {
      if (blob.type === 'image/svg+xml') {
        expect(await blob.text()).toContain('width="2" height="2" xmlns="http://www.w3.org/2000/svg"')
      }
      return { width: blob.type === 'image/webp' ? 1 : 2, height: blob.type === 'image/webp' ? 1 : 2, close }
    })
    vi.stubGlobal('createImageBitmap', decode)
    const networkHeader = {
      name: 'Network', logo: drawing, notices: ['Trademark attribution'],
      source: 'https://example.com/logo', terms: 'Brand guidelines', reviewedAt: '2026-11-16',
    }
    const input = { ...template, logo: png, sparky: jpeg, networkHeader }
    const bytes = new TextEncoder().encode(JSON.stringify(input))
    await expect(parseThemeTemplateFile(bytes)).resolves.toEqual({ ...input, name: 'Studio' })
    await expect(parseThemeTemplateFile(fileWith(webp))).resolves.toMatchObject({ logo: webp })
    expect(decode.mock.calls.map(([blob]) => blob.type)).toEqual([png.mime, jpeg.mime, drawing.mime, webp.mime])
    expect(close).toHaveBeenCalledTimes(4)
  })

  it('enforces the UTF-8 limit before reading JSON and accepts the exact limit', async () => {
    await expect(parseThemeTemplateFile('é'.repeat(MAX_THEME_TEMPLATE_BYTES / 2 + 1))).rejects.toThrow('544 KiB')
    const padded = JSON.stringify(template).padEnd(MAX_THEME_TEMPLATE_BYTES)
    await expect(parseThemeTemplateFile(padded)).resolves.toMatchObject({ version: 2 })
    await expect(parseThemeTemplateFile(new Uint8Array(MAX_THEME_TEMPLATE_BYTES + 1))).rejects.toThrow('544 KiB')
  })

  it('keeps the v1 validator and its smaller byte cap', async () => {
    const legacy = JSON.stringify({ version: 1, name: 'Legacy', scheme: 'dark', tokens: {} })
    await expect(parseThemeTemplateFile(legacy)).resolves.toMatchObject({ version: 1, name: 'Legacy' })
    await expect(parseThemeTemplateFile(legacy.padEnd(32 * 1024 + 1))).rejects.toThrow('32 KiB')
  })

  it.each([
    ['{', /valid JSON/],
    [new Uint8Array([0xff]), /UTF-8/],
    ['[]', /must be an object/],
    [JSON.stringify({ ...template, version: 3 }), /Unsupported theme format/],
    [JSON.stringify({ ...template, name: ' ' }), /theme name/],
    [JSON.stringify({ ...template, scheme: 'sepia' }), /color scheme/],
    [JSON.stringify({ ...template, colors: {} }), /color for background/],
    [JSON.stringify({ ...template, colors: { ...template.colors, text: '#111' } }), /contrast/],
    [JSON.stringify({ ...template, colors: { ...template.colors, gradient: ['#111'] } }), /gradient stops/],
    [JSON.stringify({ ...template, networkHeader: {} }), /Network header name/],
    [JSON.stringify({ ...template, sparky: null }), /Sparky.*image object/],
  ])('rejects malformed input %#', async (input, error) => {
    await expect(parseThemeTemplateFile(input)).rejects.toThrow(error)
  })
})

const pngBytes = Buffer.from(png.base64, 'base64')
const tooWide = Buffer.from(pngBytes)
tooWide.writeUInt32BE(1025, 16)
const animatedPng = Buffer.concat([pngBytes.subarray(0, 33), Buffer.from('000000086163544c0000000200000000f38d9370', 'hex'), pngBytes.subarray(33)])
const animatedWebp = Buffer.from('524946461600000057454250565038580a00000002000000000000000000', 'hex')

describe('theme images', () => {
  it('accepts a static image at exactly 128 KiB decoded from base64', async () => {
    const root = '<svg viewBox="0 0 2 2"/>'
    const image = svg(root + '<!--' + ' '.repeat(MAX_THEME_IMAGE_BYTES - root.length - 7) + '-->')
    const decode = vi.fn(async (blob: Blob) => {
      expect(await blob.text()).not.toContain('<!--')
      return { width: 2, height: 2 }
    })
    await expect(parseThemeTemplateFile(fileWith(image), decode)).resolves.toMatchObject({ logo: image })
    expect(decode).toHaveBeenCalledOnce()
  })

  it.each([
    [{ mime: 'image/gif', base64: 'R0lG' }, /PNG, JPEG, WebP or SVG/],
    [{ ...png, base64: 'a==' }, /Invalid base64/],
    [{ ...png, base64: 'YR==' }, /Invalid base64/],
    [{ ...png, base64: Buffer.alloc(MAX_THEME_IMAGE_BYTES + 1).toString('base64') }, /128 KiB/],
    [{ ...png, base64: tooWide.toString('base64') }, /1024 × 1024/],
    [{ ...png, base64: pngBytes.subarray(0, -1).toString('base64') }, /Invalid PNG/],
    [{ ...jpeg, base64: png.base64 }, /Invalid JPEG/],
    [{ ...webp, base64: png.base64 }, /Invalid WebP/],
    [{ ...png, base64: animatedPng.toString('base64') }, /Animated images/],
    [{ ...webp, base64: animatedWebp.toString('base64') }, /Animated images/],
  ])('refuses unsafe or malformed image %# before decode', async (image, error) => {
    const decode = vi.fn()
    await expect(parseThemeTemplateFile(fileWith(image), decode)).rejects.toThrow(error)
    expect(decode).not.toHaveBeenCalled()
  })

  it('requires successful decoding and checks actual pixel dimensions', async () => {
    const input = fileWith(png)
    await expect(parseThemeTemplateFile(input, async () => { throw new Error('Corrupt pixels') }))
      .rejects.toThrow(/Logo.*could not be decoded/)
    await expect(parseThemeTemplateFile(input, async () => ({ width: 1025, height: 2 }))).rejects.toThrow('1024 × 1024')
    await expect(parseThemeTemplateFile(input, async () => ({ width: 1, height: 2 }))).rejects.toThrow('do not match')
  })

  it.each([
    ['<script/>', /script/],
    ['<rect onclick="alert(1)"/>', /onclick/],
    ['<a href="#mark"><rect/></a>', /element <a>/],
    ['<path href="#mark"/>', /href/],
    ['<image href="https://example.com/logo.png"/>', /element <image>/],
    ['<rect fill="url(https://example.com/paint)"/>', /attribute fill/],
    ['<rect style="fill:red"/>', /attribute style/],
    ['<style/>', /element <style>/],
    ['<foreignObject/>', /foreignObject/],
    ['<animate attributeName="width"/>', /animate/],
    ['<rect fill="&#114;ed"/>', /entities/],
    ['<g><rect></g>', /Invalid SVG/],
  ])('refuses SVG content %s', async (markup, error) => {
    const decode = vi.fn()
    await expect(parseThemeTemplateFile(fileWith(svg('<svg viewBox="0 0 2 2">' + markup + '</svg>')), decode))
      .rejects.toThrow(error)
    expect(decode).not.toHaveBeenCalled()
  })

  it.each([
    ['<!DOCTYPE svg SYSTEM "https://example.com/theme.dtd"><svg viewBox="0 0 2 2"/>', /doctypes/],
    ['<svg/>', /finite viewBox/],
    ['<svg viewBox="0 0 1e999 2"/>', /finite viewBox/],
    ['<svg viewBox="0,,0 2 2"/>', /finite viewBox/],
    ['<svg viewBox="0 0 2 1025"/>', /1024 × 1024/],
    ['<svg viewBox="0 0 2 2" width="1025"/>', /1024 × 1024/],
  ])('refuses unsafe SVG document %s', async (markup, error) => {
    const decode = vi.fn()
    await expect(parseThemeTemplateFile(fileWith(svg(markup)), decode)).rejects.toThrow(error)
    expect(decode).not.toHaveBeenCalled()
  })
})
