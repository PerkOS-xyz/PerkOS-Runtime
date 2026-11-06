import { describe, expect, it } from 'vitest'
import type { Bot, RuntimeStatus } from '../src/shared/contract'
import { hasModel, runtimeForSparky, sparkyOf } from '../src/shared/setup'

const status = (id: string, state: RuntimeStatus['state']): RuntimeStatus => ({
  id, label: id, where: 'Somewhere', local: id !== 'free', state, detail: '', models: [], defaultModel: '', actions: [],
})

const agent = (name: string, runtime: string, avatar?: Bot['avatar']): Bot => ({
  id: name.toLowerCase(), name, role: '', runtime, model: '', instructions: '', createdAt: 0, ...(avatar === undefined ? {} : { avatar }),
})

describe('first run', () => {
  it('opens the setup until some model can answer', () => {
    expect(hasModel([status('builtin', 'needs-setup'), status('ollama', 'unavailable'), status('free', 'needs-setup')])).toBe(false)
    expect(hasModel([status('builtin', 'busy'), status('free', 'ready')])).toBe(true)
  })

  it('finds Sparky by its face, even after a rename', () => {
    expect(sparkyOf([agent('Scout', 'free'), agent('Spark', 'builtin', 'sparky')])?.id).toBe('spark')
    expect(sparkyOf([agent('Scout', 'free'), agent('Sparky', 'builtin')])?.id).toBe('sparky')
    expect(sparkyOf([agent('Scout', 'free')])).toBeUndefined()
  })

  it('moves Sparky to a model that answers, this computer first, and leaves it alone otherwise', () => {
    const sparky = agent('Sparky', 'builtin', 'sparky')
    expect(runtimeForSparky(sparky, [status('builtin', 'needs-setup'), status('free', 'ready')])).toBe('free')
    expect(runtimeForSparky(sparky, [status('free', 'ready'), status('ollama', 'ready'), status('builtin', 'busy')])).toBe('ollama')
    expect(runtimeForSparky(sparky, [status('builtin', 'ready'), status('free', 'ready')])).toBeUndefined()
    expect(runtimeForSparky(sparky, [status('builtin', 'needs-setup')])).toBeUndefined()
  })
})
