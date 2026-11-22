import { describe, expect, it } from 'vitest'
import type { Bot, BuiltinModelView, RuntimeStatus } from '../src/shared/contract'
import { sparkyAvailability } from '../src/shared/sparky-recovery'
import { answers, canAnswer, hasModel, modelAdvice, runtimeForSparky, sparkyOf } from '../src/shared/setup'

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
  const model = (id: string, sizeGb: number, more: Partial<BuiltinModelView> = {}): BuiltinModelView => ({ id, label: id, section: 'regular', source: 'test/repo', tested: true, sizeGb, thinks: false, needMemoryGb: sizeGb + 2, needDiskGb: sizeGb + 2, haveGb: 0, onDisk: false, inUse: false, recommended: false, fitsMemory: true, fitsDisk: true, ...more })
  const builtin = (memoryGb: number, models = [model('big', 11.6, { recommended: true }), model('small', 2.7)], more: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
    ...status('builtin', 'needs-setup'),
    builtin: { computer: { system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb, budgetGb: memoryGb * 0.6 }, busy: false, sections: [], models },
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
    // How much of the model's own file is here. What the runtime reports is of whichever file it is fetching:
    // the engine comes first, and is at 97 percent while the model is at 42.
    const coming = builtin(32, [model('small', 2.7, { haveGb: 1.15, download: { state: 'running', percent: 97 } })])
    expect(modelAdvice([coming, subscription('claude-code')], true)).toEqual({ kind: 'getting', label: 'small', percent: 42 })
    expect(modelAdvice([builtin(32, [model('small', 2.7, { download: { state: 'running' } })])], true)).toEqual({ kind: 'getting', label: 'small', percent: 0 })
    expect(modelAdvice([builtin(32, [model('small', 2.7, { haveGb: 2.69, download: { state: 'running' } })])], true)).toMatchObject({ percent: 99 })
    // The model's file is here whole and what downloads is what runs it: no share of the model is given.
    expect(modelAdvice([builtin(32, [model('small', 2.7, { haveGb: 2.7, onDisk: true, download: { state: 'running', percent: 30 } })])], true)).toEqual({ kind: 'getting', label: 'small' })
    // Nor one that is not a number.
    expect(modelAdvice([builtin(32, [model('small', 0, { download: { state: 'running' } })])], true)).toEqual({ kind: 'getting', label: 'small' })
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
    // One whose download stopped before the end is offered again, with why when the app knows, and whether
    // part of the file was kept to go on from.
    expect(modelAdvice([builtin(96, [model('small', 2.7, { download: { state: 'failed', failure: 'The network dropped.' } })])], true)).toMatchObject({ local: { action: 'install:small', stopped: { why: 'The network dropped.', kept: false } } })
    expect(modelAdvice([builtin(96, [model('small', 2.7, { haveGb: 1.2, download: { state: 'paused' } })])], true)).toMatchObject({ local: { stopped: { kept: true } } })
    // One whose file is here already comes before a smaller one that is not: only what runs it is to download.
    expect(modelAdvice([builtin(96, [model('small', 2.7), model('big', 11.6, { onDisk: true, haveGb: 11.6 })])], true)).toMatchObject({ local: { action: 'install:big', here: true } })
    // One that does not fit the disk or the memory is not offered.
    expect(modelAdvice([builtin(96, [model('small', 2.7, { fitsDisk: false }), model('big', 11.6)])], true)).toMatchObject({ local: { action: 'install:big' } })
  })

  it('offers a tested model even when a smaller untested model is already on disk', () => {
    const models = [model('untested', 2, { tested: false, onDisk: true }), model('tested', 3)]
    expect(modelAdvice([builtin(96, models)], true)).toMatchObject({ local: { action: 'install:tested' } })
  })

  it('says so when the computer has little memory, and why when it cannot run a model at all', () => {
    expect(modelAdvice([builtin(8, [model('small', 2.7, { recommended: true })])], true)).toMatchObject({ kind: 'choose', small: true, memoryGb: 8, local: { action: 'install:small' } })
    expect(modelAdvice([builtin(16, [model('small', 2.7)])], true)).toMatchObject({ small: false })
    // A computer sold as 16 GB reports a little less on some systems: it is not a small one.
    expect(modelAdvice([builtin(15.6, [model('small', 2.7)])], true)).toMatchObject({ small: false })
    expect(modelAdvice([builtin(12, [model('small', 2.7)])], true)).toMatchObject({ small: true })
    const blocked: RuntimeStatus = { ...builtin(4, []), state: 'unavailable', detail: 'Too little memory.', builtin: { computer: { system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 4, budgetGb: 2.4, blocked: 'A local model needs 8 GB of memory.' }, busy: false, sections: [], models: [] } }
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
    // The other local one answers in its place, when it is ready with a model to use.
    expect(canAnswer(sparky, [status('builtin', 'needs-setup'), { ...status('ollama', 'ready'), defaultModel: 'm' }])).toBe(true)
    expect(canAnswer(sparky, [status('builtin', 'needs-setup'), status('ollama', 'ready')])).toBe(false)
    // Busy with another download while a model of its own is here: it keeps answering.
    const busyWithOne = { ...status('builtin', 'busy'), models: ['small'], defaultModel: 'small' }
    expect(answers(busyWithOne)).toBe(true)
    expect(canAnswer(sparky, [busyWithOne])).toBe(true)
    expect(hasModel([busyWithOne])).toBe(true)
    expect(answers(status('builtin', 'busy'))).toBe(false)
    expect(answers({ ...status('builtin', 'unavailable'), models: ['small'] })).toBe(false)
    expect(answers(undefined)).toBe(false)
    // A model online does not answer for one on this computer.
    expect(canAnswer(sparky, [status('builtin', 'needs-setup'), status('free', 'ready')])).toBe(false)
    expect(canAnswer(agent('Sparky', 'codex', 'sparky'), [status('builtin', 'ready'), status('codex', 'needs-setup')])).toBe(false)
    expect(canAnswer(sparky, [])).toBe(false)
  })

  it('starts from what Sparky thinks with', () => {
    const resting: RuntimeStatus = { ...subscription('claude-code', { connected: true }, 'busy'), detail: 'Claude Code reached its limit. It is back at 3:40 PM.' }
    const onClaude = agent('Sparky', 'claude-code', 'sparky')
    // His subscription is only busy and comes back by itself: he waits for it, and nothing else is put in its place.
    expect(modelAdvice([builtin(96), resting, status('free', 'ready')], true, onClaude)).toEqual({ kind: 'waiting', runtime: resting })
    expect(runtimeForSparky(onClaude, [builtin(96), resting, status('free', 'ready')])).toBeUndefined()
    // What he thinks with is what he names, not a higher-ranked one he does not use.
    expect(modelAdvice([status('ollama', 'ready'), status('free', 'ready')], true, agent('Sparky', 'free', 'sparky'))).toMatchObject({ kind: 'ready', runtime: { id: 'free' } })
    // Busy with a second download while his model answers: ready, and he is left where he is.
    const busyWithOne = { ...builtin(96, [model('small', 2.7, { onDisk: true, inUse: true }), model('big', 11.6, { download: { state: 'running' } })]), state: 'busy' as const, models: ['small'], defaultModel: 'small' }
    const onBuiltin = agent('Sparky', 'builtin', 'sparky')
    expect(modelAdvice([busyWithOne, status('free', 'ready')], true, onBuiltin)).toMatchObject({ kind: 'ready', runtime: { id: 'builtin' } })
    expect(runtimeForSparky(onBuiltin, [busyWithOne, status('free', 'ready')])).toBeUndefined()
    // Where he moves is what the advice calls ready: one that is busy and still has a model counts for both.
    const signedOut = agent('Sparky', 'claude-code', 'sparky')
    expect(modelAdvice([busyWithOne, status('claude-code', 'needs-setup')], true, signedOut)).toMatchObject({ kind: 'ready', runtime: { id: 'builtin' } })
    expect(runtimeForSparky(signedOut, [busyWithOne, status('claude-code', 'needs-setup')])).toBe('builtin')
  })

  it('says what Home shows while nothing answers for him', () => {
    const onBuiltin = agent('Sparky', 'builtin', 'sparky')
    const coming = builtin(32, [model('small', 2.7, { haveGb: 1.15, download: { state: 'running' } })])
    expect(sparkyAvailability(onBuiltin, [status('builtin', 'ready')])).toBeUndefined()
    // Before the app has read what it can think with, nothing is said.
    expect(sparkyAvailability(onBuiltin, [])).toBeUndefined()
    expect(sparkyAvailability(onBuiltin, [builtin(32)])).toMatchObject({ kind: 'no-model' })
    expect(sparkyAvailability(onBuiltin, [coming])).toMatchObject({ kind: 'no-model', progress: 42 })
    // A download does not make him answer when he thinks with something else: it is not promised.
    expect(sparkyAvailability(agent('Sparky', 'free', 'sparky'), [coming, status('free', 'needs-setup')])).toMatchObject({ kind: 'no-model' })
    // A busy subscription reports that it is resting.
    const resting: RuntimeStatus = { ...subscription('claude-code', { connected: true }, 'busy'), detail: 'Claude Code reached its limit. It is back at 3:40 PM.' }
    expect(sparkyAvailability(agent('Sparky', 'claude-code', 'sparky'), [coming, resting])).toMatchObject({ kind: 'resting' })
    // Another runtime answers, and he is not on it: he still lacks one until he is moved.
    expect(sparkyAvailability(agent('Sparky', 'claude-code', 'sparky'), [status('claude-code', 'needs-setup'), status('free', 'ready')])).toMatchObject({ kind: 'no-model' })
  })
})
