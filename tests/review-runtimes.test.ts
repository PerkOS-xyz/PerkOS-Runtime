import { expect, it } from 'vitest'
import { reviewArgs, CLAUDE_CODE, CODEX, supportsReview as inTheWorkService } from '../src/main/plugins/runtime-subscriptions/vendors'
import { supportsReview } from '../src/shared/review'

it('keeps one list of what can review, for the work service and for the check before the board runs on its own', () => {
  // The same function: the check in the window and the work service never disagree about which runtimes can review.
  expect(inTheWorkService).toBe(supportsReview)
  expect(['builtin', 'free', 'ollama', 'claude-code', 'grok'].every(supportsReview)).toBe(true)
  // Codex has no mode without commands or writes; an unknown runtime is not trusted with a review.
  expect(['codex', 'hermes', 'openclaw', '', 'Claude-Code'].some(supportsReview)).toBe(false)
})

it('forwards review effort to Claude and keeps Codex review-only runs blocked', () => {
  expect(reviewArgs(CLAUDE_CODE, { cwd: process.cwd(), system: 'Review', prompt: 'Diff', model: 'sonnet', effort: 'high' }).args).toEqual(expect.arrayContaining(['--effort', 'high']))
  expect(() => reviewArgs(CODEX, { cwd: process.cwd(), system: 'Review', prompt: 'Diff', model: 'codex', effort: 'high' })).toThrow('cannot guarantee a review')
})

it('denies Claude review reads outside the task working directory', () => {
  const input = { cwd: '/work/Task Folder', system: 'Review', prompt: 'Diff', model: 'sonnet' }
  const { args } = reviewArgs(CLAUDE_CODE, input, true)
  expect(args[args.indexOf('--tools') + 1]).toBe('Read')
  expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read(/**)')
  expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk')
  expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
  expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({
    permissions: { blockReadsOutsideWorkingDirectories: true },
  })
  const folderless = reviewArgs(CLAUDE_CODE, input).args
  expect(folderless[folderless.indexOf('--tools') + 1]).toBe('')
})
