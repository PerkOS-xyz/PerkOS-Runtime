/**
 * Characters a person cannot see: zero width, direction marks, tag characters, variation selectors, blank-looking
 * letters, separators that are not a line break, and control characters. Text that others read, or that a model is
 * told, must not carry words the person looking at it cannot see.
 *
 * Built from numbers and Unicode classes, so this file holds none of them.
 */
const RANGES: ReadonlyArray<readonly [number, number]> = [
  // Control characters, except tab, line feed and carriage return.
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f],
  // Marks and letters that draw nothing, which the classes below do not cover.
  [0x034f, 0x034f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x2800, 0x2800], [0x3164, 0x3164], [0xffa0, 0xffa0], [0xfffc, 0xfffc], [0x16fe4, 0x16fe4], [0x1d159, 0x1d159],
  // Variation selectors.
  [0xfe00, 0xfe0f], [0xe0100, 0xe01ef],
]
const hex = (code: number): string => `\\u{${code.toString(16)}}`
// Format characters (zero width, direction marks, soft hyphen, tag characters), line and paragraph separators,
// private use, lone surrogates and code points that are not characters at all.
const CLASS = `\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cs}\\p{Cn}${RANGES.map(([from, to]) => (from === to ? hex(from) : `${hex(from)}-${hex(to)}`)).join('')}`
const ONE = new RegExp(`[${CLASS}]`, 'u')
const ALL = new RegExp(`[${CLASS}]`, 'gu')

/** @returns whether the text holds a character a person cannot see. */
export function hasUnseen(text: string): boolean {
  return ONE.test(text)
}

/** @returns the text without the characters a person cannot see. */
export function withoutUnseen(text: string): string {
  return text.replace(ALL, '')
}
