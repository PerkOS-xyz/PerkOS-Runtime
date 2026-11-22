import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SparkyRequests } from '../src/main/core/sparky-requests'

it('persists the last 50 requests, truncates the words, and remembers which parts were told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  try {
    const store = new SparkyRequests(dir)
    expect(store.list()).toEqual([])
    const draft = {
      id: '0', words: '📋'.repeat(301), at: 100,
      parts: [{ projectId: 'console', key: 'form', brief: 'Build the form.', taskIds: ['task-1'] }],
    }
    for (let index = 0; index <= 50; index++) store.add({ ...draft, id: String(index) })
    store.markTold('50', 'console')
    const reopened = new SparkyRequests(dir)
    const list = reopened.list()
    expect(list.map(request => request.id)).toEqual(Array.from({ length: 50 }, (_, index) => String(index + 1)))
    expect(list.at(-1)).toEqual({
      ...draft, id: '50', words: '📋'.repeat(300), parts: [{ ...draft.parts[0], told: true }],
    })
    expect(reopened.add({ ...draft, id: '50' })).toEqual(list.at(-1))
    expect(JSON.parse(readFileSync(join(dir, 'sparky-requests.json'), 'utf8'))).toEqual(list)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
