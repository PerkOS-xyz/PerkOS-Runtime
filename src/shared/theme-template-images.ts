import type { ThemeTemplateImage } from './themes'

export const MAX_THEME_IMAGE_BYTES = 128 * 1024
type Dimensions = { width: number; height: number }
// SVG blobs contain only the validated drawing and are ready to rasterize.
export type ThemeImageDecoder = (blob: Blob) => Promise<Dimensions>

async function decodeImage(blob: Blob): Promise<Dimensions> {
  const { createImageBitmap } = globalThis as {
    createImageBitmap?: (blob: Blob) => Promise<Dimensions & { close(): void }>
  }
  if (!createImageBitmap) throw new Error('An image decoder is required in this runtime.')
  const bitmap = await createImageBitmap(blob)
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

function dimensions(width: number, height: number): Dimensions {
  if (![width, height].every(side => Number.isFinite(side) && side > 0 && side <= 1024)) {
    throw new Error('Image dimensions must be positive and at most 1024 × 1024.')
  }
  return { width, height }
}

function malformed(format: string): never {
  throw new Error('Invalid ' + format + ' image bytes.')
}

function animation(): never {
  throw new Error('Animated images are forbidden.')
}

function png(view: DataView): Dimensions {
  const end = view.byteLength
  if (end < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) malformed('PNG')
  const size = dimensions(view.getUint32(16), view.getUint32(20))
  let hasData = false
  for (let offset = 8; offset + 12 <= end;) {
    const length = view.getUint32(offset)
    const kind = view.getUint32(offset + 4)
    if (kind === 0x49484452 && offset !== 8) malformed('PNG')
    offset += length + 12
    if (offset > end) malformed('PNG')
    if ([0x6163544c, 0x6663544c, 0x66644154].includes(kind)) animation() // acTL, fcTL, fdAT
    if (kind === 0x49444154) hasData = true // IDAT
    if (kind === 0x49454e44) { // IEND
      if (!length && offset === end && hasData) return size
      break
    }
  }
  return malformed('PNG')
}

function jpeg(bytes: Uint8Array, view: DataView): Dimensions {
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) malformed('JPEG')
  let size: Dimensions | undefined
  let scanning = false
  let hasScan = false
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) {
      if (scanning) continue
      break
    }
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === undefined) break
    if (scanning && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue
    scanning = false
    if (marker === 0xd9 && offset === bytes.length && size && hasScan) return size
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0xdc || offset + 2 > bytes.length) break
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > bytes.length) break
    if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8 || size) break
      size = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3))
    }
    if (marker === 0xda) {
      if (!size) break
      scanning = true
      hasScan = true
    }
    offset += length
  }
  return malformed('JPEG')
}

function webp(view: DataView): Dimensions {
  const end = view.byteLength
  if (end < 20 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== end) malformed('WebP')
  let canvas: Dimensions | undefined
  let size: Dimensions | undefined
  let offset = 12
  while (offset + 8 <= end) {
    const kind = view.getUint32(offset)
    const length = view.getUint32(offset + 4, true)
    const start = offset + 8
    offset = start + length + (length % 2)
    if (offset > end) malformed('WebP')
    if (kind === 0x414e494d || kind === 0x414e4d46) animation() // ANIM, ANMF
    if (kind === 0x56503858) { // VP8X
      if (start !== 20 || length !== 10) malformed('WebP')
      if (view.getUint8(start) & 2) animation()
      const side = (at: number) => 1 + view.getUint16(at, true) + 65536 * view.getUint8(at + 2)
      canvas = dimensions(side(start + 4), side(start + 7))
    }
    if (kind === 0x56503820) { // VP8
      if (size || length < 10 || (view.getUint8(start) & 1) ||
          view.getUint16(start + 3) !== 0x9d01 || view.getUint8(start + 5) !== 0x2a) malformed('WebP')
      size = dimensions(view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff)
    }
    if (kind === 0x5650384c) { // VP8L
      if (size || length < 5 || view.getUint8(start) !== 0x2f) malformed('WebP')
      const bits = view.getUint32(start + 1, true)
      size = dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
    }
  }
  if (!size || offset !== end || (canvas && (canvas.width !== size.width || canvas.height !== size.height))) {
    return malformed('WebP')
  }
  return size
}

const drawingElements = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'])
const number = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?'
const numberList = new RegExp('^' + number + '(?:(?:[ \\t\\r\\n]*,[ \\t\\r\\n]*|[ \\t\\r\\n]+)' + number + ')*$')
const lengthValue = new RegExp('^' + number + '(?:px|%)?$')
const svgLengths = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height',
  'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width', 'stroke-miterlimit', 'stroke-dashoffset',
])
const svgKeywords = new Map([
  ['fill-rule', /^(?:nonzero|evenodd)$/],
  ['stroke-linecap', /^(?:butt|round|square)$/],
  ['stroke-linejoin', /^(?:miter|round|bevel)$/],
  ['preserveAspectRatio', /^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?:\s+(?:meet|slice))?)$/],
])

function drawingAttribute(name: string, value: string): boolean {
  if (svgLengths.has(name)) return lengthValue.test(value)
  if (name === 'fill' || name === 'stroke' || name === 'color') {
    return /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|rgba|hsl|hsla)\([\d.,%+ /-]+\))$/i.test(value)
  }
  if (name === 'd') return /^[Mm][MmZzLlHhVvCcSsQqTtAaEe\d.,+\s-]*$/.test(value)
  if (name === 'points') return numberList.test(value)
  if (name === 'stroke-dasharray') return value === 'none' || numberList.test(value)
  if (name === 'transform') return /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([\d.eE+,\s-]+\)[\s,]*)+$/.test(value)
  return svgKeywords.get(name)?.test(value) ?? false
}

function svg(bytes: Uint8Array): { markup: string; size: Dimensions } {
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return malformed('SVG')
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(source)) return malformed('SVG')
  if (source.includes('&')) throw new Error('SVG entities and character references are forbidden.')
  if (/<!doctype/i.test(source)) throw new Error('SVG doctypes are forbidden.')
  // Parse only the drawing grammar and serialize approved attributes for the decoder.
  source = source.replace(/^<\?xml[ \t\r\n]+version=(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding=(?:"UTF-8"|'UTF-8'))?[ \t\r\n]*\?>/i, '')
  const token = /[ \t\r\n]+|<\/(\w+)[ \t\r\n]*>|<([A-Za-z][\w:-]*)([^<>]*)>/y
  const attribute = /[ \t\r\n]+([A-Za-z][\w:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/y
  const stack: string[] = []
  const output: string[] = []
  let size: Dimensions | undefined
  for (let offset = 0; offset < source.length;) {
    if (source.startsWith('<!--', offset)) {
      const end = source.indexOf('--', offset + 4)
      if (end < 0 || !source.startsWith('-->', end)) return malformed('SVG')
      offset = end + 3
      continue
    }
    token.lastIndex = offset
    const match = token.exec(source)
    if (!match) return malformed('SVG')
    offset = token.lastIndex
    const [, close, element, rest = ''] = match
    if (!close && !element) continue
    if (close) {
      if (stack.pop() !== close) return malformed('SVG')
      output.push('</' + close + '>')
      continue
    }
    const root = !size
    if (!element || (root ? element !== 'svg' : !stack.length || !drawingElements.has(element))) {
      throw new Error('SVG element <' + element + '> is forbidden in a static drawing.')
    }
    const selfClosing = rest.endsWith('/')
    const attributes = selfClosing ? rest.slice(0, -1) : rest
    const values = new Map<string, string>()
    const lastAttribute = attributes.trimEnd().length
    attribute.lastIndex = 0
    while (attribute.lastIndex < lastAttribute) {
      const entry = attribute.exec(attributes)
      if (!entry) return malformed('SVG')
      const [, name, doubleQuoted, singleQuoted] = entry
      if (!name || values.has(name)) return malformed('SVG')
      const value = (doubleQuoted ?? singleQuoted ?? '').trim()
      const allowed = root && name === 'xmlns' ? value === 'http://www.w3.org/2000/svg'
        : root && name === 'viewBox' ? true : drawingAttribute(name, value)
      if (!allowed) throw new Error('SVG attribute ' + name + ' or its value is forbidden in a static drawing.')
      values.set(name, value)
    }
    if (root) {
      const box = values.get('viewBox') ?? ''
      const [x, y, width, height, extra] = box.split(/[ ,\t\r\n]+/).map(Number)
      if (!numberList.test(box) || x === undefined || y === undefined || width === undefined ||
          height === undefined || extra !== undefined || !Number.isFinite(x + width) || !Number.isFinite(y + height)) {
        throw new Error('SVG requires a finite viewBox with four numbers.')
      }
      dimensions(width, height)
      const viewport = (name: 'width' | 'height', fallback: number) => {
        const value = values.get(name)
        return value === undefined ? fallback : Number(value.replace(/px$/, ''))
      }
      const viewportSize = dimensions(viewport('width', width), viewport('height', height))
      size = { width: Math.ceil(viewportSize.width), height: Math.ceil(viewportSize.height) }
      values.set('width', String(size.width))
      values.set('height', String(size.height))
      values.set('viewBox', [x, y, width, height].join(' '))
      values.set('xmlns', 'http://www.w3.org/2000/svg')
    }
    const serialized = Array.from(values, ([name, value]) => ' ' + name + '="' + value + '"').join('')
    output.push('<' + element + serialized + (selfClosing ? '/>' : '>'))
    if (!selfClosing) stack.push(element)
  }
  if (!size || stack.length) return malformed('SVG')
  return { markup: output.join(''), size }
}

const mimeTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const

export function prepareThemeTemplateImage(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an image object.')
  const { mime, base64 } = value as Record<string, unknown>
  const type = mimeTypes.find(type => type === mime)
  if (!type) throw new Error('Use a PNG, JPEG, WebP or SVG image.')
  if (typeof base64 !== 'string' || !base64.length) throw new Error('Expected base64 image data.')
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  if (base64.length * 3 / 4 - padding > MAX_THEME_IMAGE_BYTES) throw new Error('Image exceeds 128 KiB.')
  if (base64.length % 4 || /[^A-Za-z0-9+/]/.test(base64.slice(0, base64.length - padding))) {
    throw new Error('Invalid base64 image data.')
  }
  const binary = atob(base64)
  if (btoa(binary) !== base64) throw new Error('Invalid base64 image data.')
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
  const view = new DataView(bytes.buffer)
  let payload: string | Uint8Array<ArrayBuffer> = bytes
  let expected: Dimensions
  switch (type) {
    case 'image/png': expected = png(view); break
    case 'image/jpeg': expected = jpeg(bytes, view); break
    case 'image/webp': expected = webp(view); break
    case 'image/svg+xml': {
      const drawing = svg(bytes)
      payload = drawing.markup
      expected = drawing.size
      break
    }
  }
  return { image: { mime: type, base64 }, blob: new Blob([payload], { type }), expected }
}

export async function validateThemeTemplateImage(
  value: unknown,
  decode: ThemeImageDecoder = decodeImage,
): Promise<ThemeTemplateImage> {
  const { image, blob, expected } = prepareThemeTemplateImage(value)
  let decoded: Dimensions
  try {
    decoded = await decode(blob)
  } catch (error) {
    throw new Error('Image could not be decoded.', { cause: error })
  }
  const actual = dimensions(decoded.width, decoded.height)
  const sameSize = expected.width === actual.width && expected.height === actual.height
  const rotatedJpeg = image.mime === 'image/jpeg' && expected.width === actual.height && expected.height === actual.width
  if (!sameSize && !rotatedJpeg) {
    throw new Error('Image dimensions do not match its decoded pixels.')
  }
  return image
}
