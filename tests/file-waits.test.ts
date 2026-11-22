import { expect, it } from 'vitest'
import { fileWaits } from '../src/shared/file-waits'

it('reports the first shared file per task, ignoring case and outer whitespace', () => {
  const others = [
    { id: 'both', files: ['src/prices.ts', ' SRC/MENU.ts '] },
    { id: 'missing' },
    { id: 'unrelated', files: ['src/checkout.ts'] },
    { id: 'prices', files: ['SRC/PRICES.ts'] },
  ]
  expect(fileWaits([' src/Menu.ts ', 'src/prices.ts'], others)).toEqual([
    { id: 'both', file: 'src/Menu.ts' },
    { id: 'prices', file: 'src/prices.ts' },
  ])
  expect(fileWaits([], others)).toEqual([])
})
