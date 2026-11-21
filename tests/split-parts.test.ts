import { expect, it } from 'vitest'
import { keepSplitRequirements, originalSplitRequirements, partBuilds, restoreSplitRequirements } from '../src/shared/split-parts'

it.each([
  ['src/new.ts', true],
  ['missing/new.ts', false],
  ['src/readme.md', false],
  ['tests/new.ts', false],
])('checks whether %s builds', (file, builds) => {
  expect(partBuilds({ files: [file] }, path => path === 'src')).toBe(builds)
})

it('requires a file list and accepts an existing file', () => {
  expect(partBuilds({}, () => true)).toBe(false)
  expect(partBuilds({ files: ['app.ts'] }, path => path === 'app.ts')).toBe(true)
})

it('rejects a fragment that drops a condition from an original requirement', () => {
  const original = originalSplitRequirements({
    prompt: 'Show the screenshot list only when proof is available.',
    acceptance: 'Tests pass.',
  })
  const removals: string[] = []
  expect(keepSplitRequirements({
    name: 'Proof', prompt: 'Show the screenshot list', acceptance: 'Tests pass.',
  }, original, removals)).toEqual({ name: 'Proof', prompt: '', acceptance: 'Tests pass.' })
  expect(removals).toEqual([expect.stringContaining('removed “Show the screenshot list”')])
})

it('removes and reports an unrequested fourth point in a split part', () => {
  const prompt = '1. Update the proof panel.\n2. Show the screenshot list when proof is available.'
  const acceptance = '3. Run the proof tests.'
  const original = originalSplitRequirements({ prompt, acceptance })
  const extra = '4. Remove the screenshot list and keep it visible.'
  const removals: string[] = []
  expect(keepSplitRequirements({
    name: 'Proof', prompt, acceptance: acceptance + '\n' + extra,
  }, original, removals)).toEqual({ name: 'Proof', prompt, acceptance })
  expect(removals).toEqual([expect.stringContaining(`removed “${extra}”`)])
})

it('accepts parts that together copy the original requirements', () => {
  const original = originalSplitRequirements({
    prompt: '1. Update the proof panel.\n2. Show the screenshot list only when proof is available.',
    acceptance: 'Panel tests pass. Screenshot tests pass.',
  })
  const parts = [
    { name: 'Panel', prompt: 'Update the proof panel.', acceptance: 'Panel tests pass.' },
    { name: 'Screenshots', prompt: 'Show the screenshot list only when proof is available.', acceptance: 'Screenshot tests pass.' },
  ]
  const removals: string[] = []
  expect(parts.map(part => keepSplitRequirements(part, original, removals))).toEqual(parts)
  expect(removals).toEqual([])
  const before = structuredClone(parts)
  restoreSplitRequirements(parts, original, removals)
  expect(parts).toEqual(before)
  expect(removals).toEqual([])
})

it('restores each missing requirement verbatim to the last part', () => {
  const original = originalSplitRequirements({
    prompt: 'Update the parser. Update the caller.',
    acceptance: '1. Run the proof tests. Keep their output.\n2. Check the result.',
  })
  const parts = [
    { name: 'Parser', prompt: 'Update the parser.', acceptance: '' },
    { name: 'Caller', prompt: 'Update the caller.', acceptance: '' },
  ]
  const changes: string[] = []
  restoreSplitRequirements(parts, original, changes)
  expect(parts.map(part => part.acceptance)).toEqual(['', '- Run the proof tests. Keep their output.\n- Check the result.'])
  expect(changes).toEqual([
    expect.stringContaining('added “Run the proof tests. Keep their output.” to “Caller”'),
    expect.stringContaining('added “Check the result.” to “Caller”'),
  ])
  changes.length = 0
  restoreSplitRequirements(parts, original, changes)
  expect(changes).toEqual([])
})
