import { describe, expect, it } from 'vitest'
import { inlineToolLimit } from '../src/shared/inline-tool-limit'

describe('inline tool output limit', () => {
  it.each([
    [16384, 1024],
    [32768, 2048],
    [65536, 4096],
    [131072, 8192],
    [1000000, 12500],
    [8192, 1000],
    [32783, 2048],
  ])('sizes a %i-token window to %i tokens', (window, limit) => {
    expect(inlineToolLimit([window])).toBe(limit)
  })

  it('uses the smallest route regardless of order and follows route changes', () => {
    expect(inlineToolLimit([1000000, 65536, 131072])).toBe(4096)
    expect(inlineToolLimit([131072, 65536, 1000000])).toBe(4096)
    expect(inlineToolLimit([131072, 32768, 1000000])).toBe(2048)
    expect(inlineToolLimit([131072, 1000000])).toBe(8192)
  })

  it('keeps the existing ceiling until there are routes', () => {
    expect(inlineToolLimit([])).toBe(12500)
  })
})
