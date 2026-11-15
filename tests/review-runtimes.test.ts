import { expect, it } from 'vitest'
import { supportsReview as inTheWorkService } from '../src/main/plugins/runtime-subscriptions/vendors'
import { supportsReview } from '../src/shared/review'

it('keeps one list of what can review, for the work service and for the check before the board runs on its own', () => {
  // The same function: the check in the window can never promise a reviewer the work service would refuse.
  expect(inTheWorkService).toBe(supportsReview)
  expect(['builtin', 'free', 'ollama', 'claude-code', 'grok'].every(supportsReview)).toBe(true)
  // Codex has no mode without commands or writes; an unknown runtime is not trusted with a review.
  expect(['codex', 'hermes', 'openclaw', '', 'Claude-Code'].some(supportsReview)).toBe(false)
})
