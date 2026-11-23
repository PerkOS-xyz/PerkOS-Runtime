import { afterEach, expect, it, vi } from 'vitest'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { checkActions } from '../src/main/core/sparky-proposals'
import type { ChatMessage, Project } from '../src/shared/contract'
import type { ProposedAction } from '../src/shared/sparky-proposal'

const project = { id: 'runtime', name: 'Runtime changes' } as Project
const brief = 'Plan how to package the desktop app.'
const request = 'Ship the app as an installer.'

function offer(
  consult: (prompt: string, signal: AbortSignal) => Promise<string>,
  text: string,
  signal = new AbortController().signal,
) {
  const saveProposal = vi.fn()
  const desk = Object.assign(Object.create(SparkyDesk.prototype), {
    ctx: {
      get: (name: string) => name === 'work' ? { consult } : undefined,
      projects: { project: () => project, board: () => [] },
    },
    actionContext: () => '',
    check: (_project: Project, actions: ProposedAction[]) => checkActions(project, [], [], actions),
    saveProposal,
  })
  const message: ChatMessage = {
    role: 'assistant', at: 0, content: 'PROPOSE: ' + JSON.stringify([
      { kind: 'delegate', project: project.id, key: 'installer', brief },
    ]),
  }
  const reply: Promise<ChatMessage> = desk.propose(
    'home', message, 'proposal', true, new Map(), text, signal, undefined, true,
  )
  return { reply, saveProposal }
}

function fakeDeadline() {
  vi.useFakeTimers()
  // Node's AbortSignal.timeout uses native timers, so connect it to the test clock.
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return controller.signal
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps waiting past a minute for a project Sparky on a longer request', async () => {
  const deadline = fakeDeadline()
  const { reply, saveProposal } = offer((_prompt, signal) => new Promise(resolve => {
    setTimeout(() => {
      if (!signal.aborted) resolve('PROPOSE: [{"kind":"create","name":"Package installer"}]')
    }, 75_000)
  }), request + ' More detail.'.repeat(100))
  await vi.advanceTimersByTimeAsync(0)
  expect(deadline.mock.calls[0]?.[0]).toBeGreaterThan(75_000)
  await vi.advanceTimersByTimeAsync(75_000)
  expect((await reply).card).toMatchObject({ kind: 'proposal', intro: '', rows: [{ label: 'Create Package installer' }] })
  expect(saveProposal.mock.calls[0]?.[1].actions).toEqual([{ kind: 'create', name: 'Package installer' }])
})

it('does not offer an Admin planning task when the person stops the turn', async () => {
  fakeDeadline()
  const stop = new AbortController()
  const consult = vi.fn(() => new Promise<string>(() => {}))
  const { reply, saveProposal } = offer(consult, request, stop.signal)
  await vi.advanceTimersByTimeAsync(0)
  expect(consult).toHaveBeenCalledOnce()
  stop.abort()

  expect(await reply).toMatchObject({ content: 'Stopped.', partial: true })
  expect(saveProposal).not.toHaveBeenCalled()
})

it.each([false, true])('offers one Admin-authored planning task after a silent consult (long request: %s)', async long => {
  const deadline = fakeDeadline()
  const text = long ? request.replace(' ', '\u2028') + '\n' + 'More detail. '.repeat(400) : request
  const { reply, saveProposal } = offer(() => new Promise(() => {}), text)
  await vi.advanceTimersByTimeAsync(0)
  const wait = deadline.mock.calls[0]![0]
  if (long) expect(wait).toBe(180_000)
  else expect(wait).toBeLessThan(75_000)
  await vi.advanceTimersByTimeAsync(wait - 1)
  expect(saveProposal).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)

  const name = long ? expect.stringMatching(/^Plan: Ship the app as an installer\..*…$/) : 'Plan: ' + request
  expect(saveProposal).toHaveBeenCalledWith('home', expect.objectContaining({
    actions: [{ kind: 'create', name, prompt: expect.stringContaining(brief) }],
    targets: [expect.objectContaining({ projectId: project.id, delegate: { key: 'installer', brief } })],
  }))
  const [action] = saveProposal.mock.calls[0]![1].actions
  expect(action.name.length).toBeLessThanOrEqual(120)
  expect(action.prompt).toContain('Write a design doc and an ordered task list')
  expect(action.prompt).toContain(text)
  expect((await reply).card).toMatchObject({
    kind: 'proposal',
    intro: expect.stringContaining('Runtime changes — Sparky Admin wrote the planning task for “'
      + brief + '” because its Sparky PM did not answer in time.'),
    rows: [{ label: expect.stringContaining('Create Plan: ' + request) }],
  })
})
