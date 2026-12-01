import { describe, expect, it, vi } from 'vitest'
import { confirmReach, PAGE_CHARS, PAGE_LINES, QuestionQueue, reachPages, type ReachMessage } from '../src/main/reach-confirm'
import { LINK_REACH_PART_MS } from '../src/shared/linked-timeout'

const commands = Array.from({ length: 13 }, (_, index) => `npm run step${index + 1}`)

/** Answers each message in turn, and keeps what was shown. */
function answering(...answers: Array<number | undefined>) {
  const shown: ReachMessage[] = []
  const show = vi.fn(async (message: ReachMessage) => {
    shown.push(message)
    return answers.shift()
  })
  return { show, shown }
}

describe('asking about a change that widens reach', () => {
  it('splits a long change into parts that leave nothing out', () => {
    const pages = reachPages(commands.join('\n'))
    expect(pages).toHaveLength(2)
    expect(pages[1]).toContain('npm run step13')
    expect(pages.join('\n')).toBe(commands.join('\n'))
    const long = 'x'.repeat(PAGE_CHARS * 2 + 10)
    const parts = reachPages(`Instructions:\n${long}`)
    expect(parts.join('\n').replaceAll('\n', '')).toBe(`Instructions:${long}`)
    for (const page of [...pages, ...parts]) {
      expect(page.length).toBeLessThanOrEqual(PAGE_CHARS)
      expect(page.split('\n').length).toBeLessThanOrEqual(PAGE_LINES)
    }
  })

  it('shows the 13th added command before anything is approved', async () => {
    const { show, shown } = answering(1, 1)
    await expect(confirmReach({ computer: 'Studio', change: { summary: 'Add these 13 commands?', detail: commands.join('\n') } }, show)).resolves.toBe(true)
    expect(shown).toHaveLength(2)
    expect(shown[0]).toMatchObject({ buttons: ['Decline', 'Next'], defaultId: 0, cancelId: 0 })
    expect(shown[1]?.buttons).toEqual(['Decline', 'Allow change'])
    expect(shown[1]?.detail).toContain('npm run step13')
    expect(shown.map(message => message.detail).join('\n')).toContain(commands.join('\n').split('\n').slice(0, 12).join('\n'))

    // Declining the last part, or pressing Return or Esc on the first, approves nothing.
    await expect(confirmReach({ computer: 'Studio', change: { summary: 'Add?', detail: commands.join('\n') } }, answering(1, 0).show)).resolves.toBe(false)
    const stopped = answering(0)
    await expect(confirmReach({ computer: 'Studio', change: { summary: 'Add?', detail: commands.join('\n') } }, stopped.show)).resolves.toBe(false)
    expect(stopped.shown).toHaveLength(1)
  })

  it('leaves a kept question undecided on Return, Esc, Decide later or a window that went away', async () => {
    const request = { computer: 'Studio', kept: true as const, change: { summary: 'Let agents run these?', detail: 'npm test' } }
    const later = answering(0)
    await expect(confirmReach(request, later.show)).resolves.toBeUndefined()
    expect(later.shown[0]).toMatchObject({ buttons: ['Decide later', 'Decline', 'Approve'], defaultId: 0, cancelId: 0 })
    await expect(confirmReach(request, answering(undefined).show)).resolves.toBeUndefined()
    await expect(confirmReach(request, answering(1).show)).resolves.toBe(false)
    await expect(confirmReach(request, answering(2).show)).resolves.toBe(true)
  })

  it('shows no hidden characters', async () => {
    const { show, shown } = answering(1)
    await confirmReach({ computer: 'Stu‮dio', change: { summary: 'Allow​?', detail: 'npm\u0007 test' } }, show)
    expect(shown[0]).toMatchObject({ message: 'Studio is asking to change agent access', detail: 'Allow?\n\nnpm test' })
  })

  it('refuses a late approval when a part runs out of reading time', async () => {
    vi.useFakeTimers()
    try {
      const show = vi.fn((_message: ReachMessage, signal: AbortSignal) => new Promise<number>(resolve => {
        signal.addEventListener('abort', () => resolve(1), { once: true })
      }))
      const result = confirmReach({ computer: 'Studio', change: { summary: 'New instructions', detail: 'x'.repeat(PAGE_CHARS * 2) } }, show)
      await vi.advanceTimersByTimeAsync(LINK_REACH_PART_MS)
      await expect(result).resolves.toBeUndefined()
      expect(show).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the queue of questions at the window', () => {
  it('lets a waiting question leave as soon as its signal aborts', async () => {
    const queue = new QuestionQueue()
    let finish!: () => void
    const first = queue.run(() => new Promise<void>(resolve => { finish = resolve }))
    const controller = new AbortController()
    const asked = vi.fn(async () => 'asked')
    const waiting = queue.run(asked, controller.signal)
    const after = queue.run(async () => 'after')
    const idle = vi.fn()
    const drained = queue.whenIdle().then(idle)
    expect(queue.size).toBe(3)
    controller.abort(new Error('expired'))
    await expect(waiting).rejects.toThrow('expired')
    expect(queue.size).toBe(2)
    expect(idle).not.toHaveBeenCalled()
    finish()
    await first
    await expect(after).resolves.toBe('after')
    await drained
    expect(idle).toHaveBeenCalledTimes(1)
    expect(asked).not.toHaveBeenCalled()
    expect(queue.size).toBe(0)
  })
})
