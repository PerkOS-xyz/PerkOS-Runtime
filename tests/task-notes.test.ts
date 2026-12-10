import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PerkOSAgentEngine } from '../src/main/engine/agent-engine'
import { Engine } from '../src/main/core/engine'

describe('engine task notes', () => {
  it('sends a user message through the kernel steer entry point', () => {
    const agent = { steer: vi.fn() }
    PerkOSAgentEngine.prototype.steer.call({} as PerkOSAgentEngine, agent as never, 'Change the title')
    expect(agent.steer).toHaveBeenCalledWith(expect.objectContaining({
      content: [{ type: 'text', text: 'Change the title' }],
    }))
  })

  it('only delivers to the active task conversation', async () => {
    const agent = { status: 'running' }
    const kernel = { steer: vi.fn() }
    const engine = {
      kernel: Promise.resolve(kernel),
      live: new Map([['task-123', { agent, folder: '/task' }]]),
    }
    expect(await Engine.prototype.steer.call(engine as never, 'task-123', 'Next step')).toBe(true)
    expect(kernel.steer).toHaveBeenCalledWith(agent, 'Next step')
    agent.status = 'idle'
    expect(await Engine.prototype.steer.call(engine as never, 'task-123', 'Late note')).toBe(false)
    expect(kernel.steer).toHaveBeenCalledTimes(1)
  })
})

it('reads a mid-turn note at the next real kernel step', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'perkos-steer-'))
  const kernel = await PerkOSAgentEngine.start(folder)
  const route = { id: 'notes-test', label: 'Notes test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const requests: string[] = []
  kernel.ctx.on('llm/stream', async function* (options) {
    requests.push(JSON.stringify(options))
    if (requests.length === 1) {
      entered()
      await gate
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const controller = new AbortController()
  try {
    const agent = await kernel.open(undefined, folder, route)
    const turn = kernel.turn(agent, { route, access: 'confined', persona: 'Test', text: 'Start', signal: controller.signal, onEvent: () => {}, ask: async () => false })
    await started
    kernel.steer(agent, 'Use the blue version at your next step')
    release()
    expect(await turn).toEqual({ kind: 'completed' })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain('Use the blue version at your next step')
  } finally {
    release?.()
    controller.abort()
    await kernel.dispose()
    rmSync(folder, { recursive: true, force: true })
  }
})
