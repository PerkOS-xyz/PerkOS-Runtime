// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { captureComponent } from '../capture-views'

const require = createRequire(import.meta.url)
const { discoverViews } = require('../../../../scripts/shot-views.cjs')

it('resolves the renderer component for every discovered capture and its query', () => {
  for (const view of discoverViews().values()) {
    for (const chat of ['open', 'closed']) {
      const params = new URLSearchParams({ shot: view.name, chat, ...view.query })
      expect(captureComponent(params)?.name, view.name).toBe(chat === 'open' && view.withChat ? view.withChat : view.component)
    }
  }
  expect(captureComponent(new URLSearchParams('shot=unknown-view'))).toBeUndefined()
})
