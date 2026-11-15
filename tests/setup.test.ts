import { describe, expect, it } from 'vitest'
import type { Bot, RuntimeStatus } from '../src/shared/contract'
import { canAnswer, hasModel, modelAdvice, runtimeForSparky, sparkyOf } from '../src/shared/setup'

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

describe('what Sparky recommends about the model he thinks with', () => {
  const model = (id: string, sizeGb: number, more: object = {}) => ({ id, label: id, sizeGb, thinks: false, needMemoryGb: sizeGb + 2, needDiskGb: sizeGb + 2, haveGb: 0, onDisk: false, inUse: false, recommended: false, fitsMemory: true, fitsDisk: true, ...more })
  const builtin = (memoryGb: number, models = [model('big', 11.6, { recommended: true }), model('small', 2.7)], more: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
    ...status('builtin', 'needs-setup'),
    builtin: { computer: { system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb, budgetGb: memoryGb * 0.6 }, busy: false, models },
    ...more,
  })
  const subscription = (id: string, cli: Partial<NonNullable<RuntimeStatus['cli']>> = {}, state: RuntimeStatus['state'] = 'needs-setup'): RuntimeStatus => ({
    ...status(id, state), local: false, subscription: true, label: id === 'claude-code' ? 'Claude Code' : id,
    actions: [{ id: 'connect', label: `Connect ${id}`, primary: true }],
    cli: { installed: true, signedIn: true, connected: false, login: 'login', ...cli },
  })

  it('says what can already answer, this computer first', () => {
    expect(modelAdvice([builtin(32), status('free', 'ready'), status('ollama', 'ready')], true)).toMatchObject({ kind: 'ready', runtime: { id: 'ollama' } })
    expect(modelAdvice([builtin(32), status('free', 'ready'), subscription('codex', { connected: true }, 'ready')], true)).toMatchObject({ kind: 'ready', runtime: { id: 'codex' } })
    // Ready is ready, with or without a network.
    expect(modelAdvice([status('ollama', 'ready')], false)).toMatchObject({ kind: 'ready' })
  })

  it('says how far a model on its way is', () => {
    const coming = builtin(32, [model('small', 2.7, { download: { state: 'running', percent: 42 } })])
    expect(modelAdvice([coming, subscription('claude-code')], true)).toEqual({ kind: 'getting', label: 'small', percent: 42 })
    // One that stopped is not on its way.
    expect(modelAdvice([builtin(32, [model('small', 2.7, { download: { state: 'paused' } })])], true).kind).toBe('choose')
  })

  it('offers to connect a subscription that is installed and signed in, in its order, and names the others', () => {
    const advice = modelAdvice([builtin(96), subscription('grok'), subscription('codex'), subscription('claude-code'), status('free', 'needs-setup')], true)
    expect(advice).toMatchObject({ kind: 'connect', runtime: { id: 'claude-code' }, action: { id: 'connect' } })
    expect(advice.kind === 'connect' && advice.others.map(each => each.id)).toEqual(['codex', 'grok'])
    // Not installed, or not signed in: signing in is the vendor's step, so it is not what he offers.
    expect(modelAdvice([builtin(96), subscription('claude-code', { signedIn: false }), subscription('codex', { installed: false })], true).kind).toBe('choose')
    // Signed in and with nothing to press: it is left to the list of every way.
    expect(modelAdvice([builtin(96), { ...subscription('claude-code'), actions: [] }], true).kind).toBe('choose')
  })

  it('offers the smallest model this computer can run, so the first answer comes soon', () => {
    expect(modelAdvice([builtin(96)], true)).toEqual({ kind: 'choose', local: { action: 'install:small', label: 'small', sizeGb: 2.7 }, small: false, memoryGb: 96 })
    // One whose download stopped before the end is offered again, with why when the app knows.
    expect(modelAdvice([builtin(96, [model('small', 2.7, { download: { state: 'failed', failure: 'The network dropped.' } })])], true)).toMatchObject({ local: { action: 'install:small', stopped: { why: 'The network dropped.' } } })
    expect(modelAdvice([builtin(96, [model('small', 2.7, { download: { state: 'paused' } })])], true)).toMatchObject({ local: { stopped: {} } })
    // One that does not fit the disk or the memory is not offered.
    expect(modelAdvice([builtin(96, [model('small', 2.7, { fitsDisk: false }), model('big', 11.6)])], true)).toMatchObject({ local: { action: 'install:big' } })
  })

  it('says so when the computer has little memory, and why when it cannot run a model at all', () => {
    expect(modelAdvice([builtin(8, [model('small', 2.7, { recommended: true })])], true)).toMatchObject({ kind: 'choose', small: true, memoryGb: 8, local: { action: 'install:small' } })
    expect(modelAdvice([builtin(16, [model('small', 2.7)])], true)).toMatchObject({ small: false })
    const blocked: RuntimeStatus = { ...builtin(4, []), state: 'unavailable', detail: 'Too little memory.', builtin: { computer: { system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 4, budgetGb: 2.4, blocked: 'A local model needs 8 GB of memory.' }, busy: false, models: [] } }
    expect(modelAdvice([blocked], true)).toEqual({ kind: 'choose', small: true, memoryGb: 4, why: 'A local model needs 8 GB of memory.' })
    // Nothing is known of this computer: the way online is still there.
    expect(modelAdvice([status('free', 'needs-setup')], true)).toEqual({ kind: 'choose', small: false })
  })

  it('says when neither way can start: nothing here, and no network', () => {
    expect(modelAdvice([builtin(96), status('free', 'needs-setup')], false)).toEqual({ kind: 'offline' })
    // A subscription already signed in is still offered: connecting it needs no download.
    expect(modelAdvice([builtin(96), subscription('claude-code')], false).kind).toBe('connect')
  })

  it('knows whether a message to Sparky would be answered', () => {
    const sparky = agent('Sparky', 'builtin', 'sparky')
    expect(canAnswer(sparky, [status('builtin', 'ready')])).toBe(true)
    // The other local one answers in its place.
    expect(canAnswer(sparky, [status('builtin', 'needs-setup'), status('ollama', 'ready')])).toBe(true)
    // A model online does not answer for one on this computer.
    expect(canAnswer(sparky, [status('builtin', 'needs-setup'), status('free', 'ready')])).toBe(false)
    expect(canAnswer(agent('Sparky', 'codex', 'sparky'), [status('builtin', 'ready'), status('codex', 'needs-setup')])).toBe(false)
    expect(canAnswer(sparky, [])).toBe(false)
  })
})
