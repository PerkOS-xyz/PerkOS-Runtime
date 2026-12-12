// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BuiltinModels } from '../src/renderer/src/settings/BuiltinModels'

let root, container, onAct, onCheck

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  onAct = vi.fn().mockResolvedValue(true)
  onCheck = vi.fn().mockResolvedValue(undefined)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await act(() => root.unmount())
  container.remove()
})

const computer = (over = {}) => ({ chip: 'Apple M2 Max', system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 96, budgetGb: 57.6, freeDiskGb: 412, ...over })
const model = (id, label, sizeGb, over = {}) => ({
  id, label, section: 'regular', source: 'maker/model', tested: true, sizeGb, thinks: false, needMemoryGb: sizeGb + (sizeGb < 16 ? 2 : 3), needDiskGb: sizeGb + 2, haveGb: 0,
  onDisk: false, inUse: false, recommended: false, fitsMemory: true, fitsDisk: true, ...over,
})
const large = (over = {}) => model('qwen3-coder-30b-a3b', 'Qwen3-Coder 30B A3B', 18.6, { usesGb: 20.9, ...over })
const middle = (over = {}) => model('gpt-oss-20b', 'GPT-OSS 20B', 11.6, { usesGb: 12.4, thinks: true, ...over })
const small = (over = {}) => model('qwen3.5-4b', 'Qwen3.5 4B', 2.7, { usesGb: 5.3, ...over })
const onDisk = sizeGb => ({ onDisk: true, haveGb: sizeGb, needDiskGb: 0 })

const render = view => act(async () => root.render(<BuiltinModels view={{ sections: [], ...view }} onAct={onAct} onCheck={onCheck} />))
const text = () => container.textContent
const rows = () => [...container.querySelectorAll('li.bm-row')]
const row = label => rows().find(each => each.querySelector('strong').textContent === label)
const buttons = within => [...within.querySelectorAll('button')].filter(button => !button.closest('details:not([open])'))
const state = within => within.querySelector('.model-state').textContent
const press = button => act(async () => button.click())
const said = () => container.querySelector('[role="status"]').textContent

it('says what the computer has and why these models, then lists them largest first', async () => {
  await render({ computer: computer(), busy: false, models: [large({ recommended: true }), middle(), small({ inUse: true, ...onDisk(2.7) })] })

  // The computer, as its owner knows it.
  expect([...container.querySelectorAll('.bm-facts dt')].map(each => each.textContent)).toEqual(['Chip', 'Memory', 'Free disk'])
  expect([...container.querySelectorAll('.bm-facts dd')].map(each => each.textContent)).toEqual(['Apple M2 Max', '96 GB', '412.0 GB'])
  expect(container.querySelector('.bm-machine').getAttribute('aria-label')).toBe('This computer: Apple M2 Max, 96 GB of memory, 412.0 GB free disk')
  expect(text()).toContain('A model may use up to about 57.6 GB of your memory, which is 60%. Your other apps keep the rest.')

  expect(rows().map(each => each.querySelector('strong').textContent)).toEqual(['Qwen3-Coder 30B A3B', 'GPT-OSS 20B', 'Qwen3.5 4B'])
  expect([...container.querySelectorAll('h4')].map(heading => heading.textContent)).toEqual(['Regular', 'Your own'])
  const best = row('Qwen3-Coder 30B A3B')
  expect(best.querySelector('.option-tag').textContent).toBe('Recommended')
  expect(best.querySelector('.option-where').textContent).toBe('18.6 GB download · uses about 20.9 GB of memory')
  expect(best.querySelector('.bm-status').textContent).toBe('Recommended: the biggest this computer has room for. Your current model keeps working while it downloads.')
  expect(row('GPT-OSS 20B').querySelector('.bm-status').textContent).toBe('A smaller choice that uses less memory and disk.')
  expect(row('GPT-OSS 20B').querySelector('.bm-note').textContent).toBe('Thinks before it answers, so replies start a little later.')
  expect(best.querySelector('.bm-note')).toBeNull()

  const inUse = row('Qwen3.5 4B')
  expect(state(inUse)).toBe('In use')
  expect(inUse.dataset.inUse).toBe('true')
  expect(inUse.querySelector('.option-where').textContent).toBe('2.7 GB on disk · uses about 5.3 GB of memory')
  expect(inUse.querySelector('.bm-status').textContent).toBe('In use. It loads when an agent talks.')
  expect(buttons(inUse).map(button => [button.textContent, button.disabled])).toEqual([['Free memory', true]])

  // With a model in use the app offers and does not push: no highlighted button anywhere.
  expect(container.querySelectorAll('button.primary')).toHaveLength(0)
  expect(state(best)).toBe('Not downloaded')
  expect(buttons(best)).toHaveLength(1)
  const download = buttons(best)[0]
  expect(download.textContent).toBe('Download')
  expect(download.getAttribute('aria-label')).toBe('Download Qwen3-Coder 30B A3B, 18.6 GB')
  await press(download)
  expect(onAct).toHaveBeenCalledWith('install:qwen3-coder-30b-a3b')
  expect(said()).toBe('Downloading Qwen3-Coder 30B A3B.')
})

it('groups models in section order and describes untested downloads', async () => {
  const heretic = model('heretic', 'Heretic variant', 3, { section: 'heretic', source: 'community/variant', base: 'Qwen3.5 4B', tested: false })
  const uncensored = model('uncensored', 'Uncensored variant', 3, { section: 'uncensored' })
  const custom = model('custom', 'My model', 3, { section: 'custom' })
  const sections = ['heretic', 'uncensored'].map(id => ({ id, accepted: true, models: 1 }))
  await render({ computer: computer(), busy: false, models: [custom, uncensored, small(), heretic], sections })

  const headings = [...container.querySelectorAll('h4')]
  expect(headings.map(heading => [heading.textContent, heading.closest('section').querySelector('li strong').textContent])).toEqual([
    ['Regular', 'Qwen3.5 4B'], ['Heretic', 'Heretic variant'], ['Uncensored', 'Uncensored variant'], ['Your own', 'My model'],
  ])
  const variant = row(heretic.label)
  expect(variant.querySelector('.bm-source').textContent).toBe('community/variant · Based on Qwen3.5 4B')
  const download = buttons(variant)[0]
  expect(download.textContent).toBe('Download')
  expect(document.getElementById(download.getAttribute('aria-describedby')).textContent)
    .toBe("Not tested by PerkOS on this computer's engine yet. It may not load.")
  expect(row('Qwen3.5 4B').querySelector('.bm-untested')).toBeNull()
})

const customAddress = 'https://huggingface.co/maker/model/resolve/main/model.gguf'
const ownModel = (over = {}) => model('custom-model', 'My model', 3, { section: 'custom', ...over })
const customView = { computer: computer(), busy: false, models: [] }

async function submitAddress(address) {
  const field = container.querySelector('form input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, address)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press(field.form.querySelector('button'))
  return field
}

it('reads a custom address and lists the new model with its size and notice', async () => {
  // Even a model too large for this computer belongs in Your own.
  const candidate = ownModel({ unavailable: 'memory' })
  let finish
  const add = vi.fn(() => new Promise(resolve => { finish = resolve }))
  vi.stubGlobal('perkos', { runtimes: { act: add } })
  await render(customView)
  const field = await submitAddress(customAddress)
  expect(add).toHaveBeenCalledExactlyOnceWith('builtin', `custom:add:${customAddress}`)
  expect(field.form.textContent).toContain("Reading the file's details…")
  expect(field.form.querySelector('button').disabled).toBe(true)

  await act(async () => finish())
  await render({ ...customView, models: [candidate] })
  expect(field.value).toBe('')
  const added = row(candidate.label)
  expect(added.closest('section').querySelector('h4').textContent).toBe('Your own')
  expect(added.textContent).toContain('3.0 GB')
  expect(added.textContent).toContain('Not reviewed by PerkOS. Check its license and who made it.')
})

it('shows the runtime refusal under the address field', async () => {
  const refusal = 'Use an HTTPS address for a .gguf file on Hugging Face.'
  vi.stubGlobal('perkos', { runtimes: { act: vi.fn().mockRejectedValue(new Error(refusal)) } })
  await render(customView)
  const field = await submitAddress('https://example.com/model.gguf')
  expect(field.form.querySelector('[role="alert"]').textContent).toBe(refusal)
  expect(field.value).toBe('https://example.com/model.gguf')
})

it('removes a custom model from the list on the second press', async () => {
  const candidate = ownModel()
  await render({ ...customView, models: [candidate] })
  const remove = buttons(row(candidate.label)).find(button => button.textContent === 'Remove from the list')
  await press(remove)
  expect(remove.textContent).toBe('Yes, remove My model from the list')
  expect(onAct).not.toHaveBeenCalled()
  await press(remove)
  expect(onAct).toHaveBeenCalledExactlyOnceWith('custom:remove:custom-model')
})

it.each([
  ['heretic', 'Heretic', 'changed', 1],
  ['uncensored', 'Uncensored', 'retrained', 2],
])('opens and hides the %s section with explicit confirmation', async (id, heading, verb, count) => {
  const variant = model(id, `${heading} variant`, 3, { section: id })
  const unavailable = model(`${id}-large`, `Large ${heading} variant`, 30, { section: id, unavailable: 'memory' })
  const view = { computer: computer(), busy: false, models: [small()], sections: [{ id, accepted: false, models: count }] }
  await render(view)

  const section = [...container.querySelectorAll('h4')].find(each => each.textContent === heading).closest('section')
  expect(section.textContent).toContain(`${count} ${count === 1 ? 'model' : 'models'}, hidden.`)
  expect(section.querySelector('ul')).toBeNull()
  expect(text()).not.toContain(variant.label)
  const show = buttons(section)[0]
  expect(show.textContent).toBe(`Show ${heading} models`)
  await press(show)
  expect(onAct).not.toHaveBeenCalled()
  expect(text()).not.toContain(variant.label)
  expect(show.textContent).toBe(`Yes, show ${heading} models`)
  expect(document.getElementById(show.getAttribute('aria-describedby')).textContent.trim())
    .toBe(`These models were ${verb} by people in the community so they do not refuse requests. PerkOS did not make or review them. You are responsible for how you use them.`)
  await press(show)
  expect(onAct).toHaveBeenCalledExactlyOnceWith(`section:accept:${id}`)

  await render({ ...view, sections: [{ ...view.sections[0], accepted: true }], models: [...view.models, variant, unavailable] })
  expect(row(variant.label)).toBeDefined()
  const hide = buttons(section).find(button => button.textContent === 'Hide')
  await press(hide)
  expect(onAct).toHaveBeenLastCalledWith(`section:hide:${id}`)

  await render({ ...view, models: [...view.models, variant, unavailable] })
  expect(text()).not.toContain(variant.label)
  expect(text()).not.toContain(unavailable.label)
})

it.each([true, false])('keeps focus on Cancel when a download starts (tested: %s)', async tested => {
  const candidate = small({ tested })
  const view = { computer: computer(), busy: false, models: [candidate], sections: [] }
  onAct.mockImplementation(async () => {
    root.render(<BuiltinModels
      view={{ ...view, busy: true, models: [{ ...candidate, download: { state: 'running' } }] }}
      onAct={onAct}
      onCheck={onCheck}
    />)
    return true
  })
  await render(view)

  const download = buttons(row(candidate.label))[0]
  download.focus()
  expect(document.activeElement).toBe(download)
  await press(download)

  const modelRow = row(candidate.label)
  const cancel = buttons(modelRow)[0]
  expect(cancel.textContent).toBe('Cancel')
  expect(document.activeElement).toBe(cancel)
  expect(modelRow.querySelector('.bm-untested')).toBeNull()
})

it('points at one button only when nothing is in use yet', async () => {
  await render({ computer: computer(), busy: false, models: [large({ recommended: true }), middle(), small()] })
  expect([...container.querySelectorAll('button.primary')].map(each => each.getAttribute('aria-label'))).toEqual(['Download Qwen3-Coder 30B A3B, 18.6 GB'])
  expect(row('Qwen3-Coder 30B A3B').querySelector('.bm-status').textContent).toBe('Recommended: the biggest this computer has room for.')
  expect(buttons(row('Qwen3.5 4B'))[0].className).toBe('ghost')
})

it('shows a download in its own row, and makes the others wait in words', async () => {
  await render({
    computer: computer(),
    busy: true,
    models: [large({ recommended: true, haveGb: 7.8, download: { state: 'running', percent: 42 } }), middle(), small({ inUse: true, ...onDisk(2.7) })],
  })
  const downloading = row('Qwen3-Coder 30B A3B')
  expect(state(downloading)).toBe('Downloading')
  expect(downloading.querySelector('.bm-status').textContent).toBe('Downloading. Qwen3.5 4B stays in use until this one is ready.')
  expect(downloading.querySelector('.progress-label').textContent).toBe('42% · 7.8 GB of 18.6 GB')
  const bar = downloading.querySelector('[role="progressbar"]')
  expect(bar.getAttribute('aria-valuenow')).toBe('42')
  expect(bar.getAttribute('aria-valuetext')).toBe('42 percent, 7.8 GB of 18.6 GB')
  expect(buttons(downloading).map(each => each.textContent)).toEqual(['Cancel'])

  expect(state(row('GPT-OSS 20B'))).toBe('Waiting')
  expect(buttons(row('GPT-OSS 20B')).map(button => [button.textContent, button.disabled])).toEqual([['Download', true]])
  expect(row('GPT-OSS 20B').querySelector('.bm-status').textContent).toBe('Waiting. Only one download runs at a time.')

  await press(buttons(downloading)[0])
  expect(onAct).toHaveBeenCalledWith('cancel')
})

it('offers to resume a download that was stopped, and to try again one that failed', async () => {
  await render({
    computer: computer(),
    busy: false,
    models: [
      large({ recommended: true, haveGb: 7.8, needDiskGb: 12.8, download: { state: 'paused', percent: 42 } }),
      middle({ download: { state: 'failed', percent: 0, failure: 'The connection was lost.' } }),
      small({ inUse: true, ...onDisk(2.7) }),
    ],
  })
  const paused = row('Qwen3-Coder 30B A3B')
  expect(state(paused)).toBe('Paused')
  expect(paused.dataset.paused).toBe('true')
  expect(paused.querySelector('.bm-status').textContent).toBe('Paused at 7.8 GB of 18.6 GB. Resume to continue where it stopped.')
  expect(paused.querySelector('.progress-label').textContent).toBe('42% · 7.8 GB of 18.6 GB · paused')
  expect(buttons(paused).map(each => [each.textContent, each.getAttribute('aria-label')])).toEqual([['Resume', 'Resume download of Qwen3-Coder 30B A3B']])

  const failed = row('GPT-OSS 20B')
  expect(state(failed)).toBe('Download failed')
  expect(failed.querySelector('[role="alert"]').textContent).toBe('Download stopped. The connection was lost.')
  expect(failed.querySelector('[role="progressbar"]')).toBeNull()
  expect(buttons(failed).map(each => each.textContent)).toEqual(['Try again'])
  await press(buttons(failed)[0])
  expect(onAct).toHaveBeenCalledWith('install:gpt-oss-20b')
})

it('switches to a model that is here with one press, and deletes one only on the second', async () => {
  await render({
    computer: computer(),
    busy: false,
    models: [large({ recommended: true, ...onDisk(18.6) }), middle({ inUse: true, ...onDisk(11.6), loaded: { context: 65536 } }), small(onDisk(2.7))],
  })
  expect(text()).toContain('The model in use cannot be deleted. Use another one first.')
  const loaded = row('GPT-OSS 20B')
  expect(loaded.querySelector('.bm-status').textContent).toBe('In use. Loaded now, 65,536 tokens of context.')
  expect(buttons(loaded).map(each => each.textContent)).toEqual(['Free memory'])

  const other = row('Qwen3.5 4B')
  expect(other.querySelector('.bm-status').textContent).toBe('On this computer. Ready to use.')
  expect(state(other)).toBe('Ready')
  expect(buttons(other).map(button => button.textContent)).toEqual(['Use'])
  other.querySelector('details').open = true
  expect(buttons(other).map(each => [each.textContent, each.getAttribute('aria-label')])).toEqual([['Use', 'Use Qwen3.5 4B'], ['Delete', 'Delete Qwen3.5 4B, frees 2.7 GB']])

  // Delete asks first.
  await press(buttons(other)[1])
  expect(onAct).not.toHaveBeenCalled()
  expect(buttons(other)[1].textContent).toBe('Yes, delete Qwen3.5 4B')
  expect(buttons(other)[1].className).toBe('danger')
  await press(buttons(other)[1])
  expect(onAct).toHaveBeenCalledWith('remove:qwen3.5-4b')
  expect(said()).toBe('Qwen3.5 4B deleted. 2.7 GB freed.')

  // Use is one press, and the keyboard stays on that row.
  await press(buttons(row('Qwen3-Coder 30B A3B'))[0])
  expect(onAct).toHaveBeenLastCalledWith('use:qwen3-coder-30b-a3b')
  expect(said()).toBe('Qwen3-Coder 30B A3B is now in use. It loads when an agent talks.')
  expect(document.activeElement).toBe(row('Qwen3-Coder 30B A3B'))

  await press(buttons(loaded)[0])
  expect(onAct).toHaveBeenLastCalledWith('stop')
})

it('says nothing happened when an action fails', async () => {
  onAct.mockResolvedValue(false)
  await render({ computer: computer(), busy: false, models: [large({ recommended: true, ...onDisk(18.6) }), small({ inUse: true, ...onDisk(2.7) })] })
  await press(buttons(row('Qwen3-Coder 30B A3B'))[0])
  expect(said()).toBe('')
})

it('keeps the models this computer cannot run out of the list, with the reason for each', async () => {
  await render({
    computer: computer({ chip: 'Apple M1', memoryGb: 16, budgetGb: 9.6 }),
    busy: false,
    models: [large({ fitsMemory: false, unavailable: 'memory' }), middle({ fitsMemory: false, unavailable: 'memory' }), small({ recommended: true })],
  })
  expect(rows().map(each => each.querySelector('strong').textContent)).toEqual(['Qwen3.5 4B'])
  const more = container.querySelector('details.bm-more')
  expect(more.open).toBe(false)
  expect(more.querySelector('summary').textContent).toBe('Models this computer cannot run (2)')
  expect([...more.querySelectorAll('li')].map(each => each.textContent)).toEqual([
    'Qwen3-Coder 30B A3B · 18.6 GBmaker/modelNeeds about 21.6 GB of memory. This computer can use about 9.6 GB.',
    'GPT-OSS 20B · 11.6 GBmaker/modelNeeds about 13.6 GB of memory. This computer can use about 9.6 GB.',
  ])
  // Nothing smaller to compare the only row with.
  expect(row('Qwen3.5 4B').querySelector('.bm-status').textContent).toBe('Recommended: the biggest this computer has room for.')
})

it('says so off Apple Silicon, where only the small model is listed', async () => {
  await render({
    computer: { system: 'Linux', arch: 'x64', appleSilicon: false, memoryGb: 32, budgetGb: 19.2, freeDiskGb: 100 },
    busy: false,
    models: [large({ fitsMemory: false, unavailable: 'system' }), small({ recommended: true })],
  })
  expect([...container.querySelectorAll('.bm-facts dd')].map(each => each.textContent)).toEqual(['Linux, x64', '32 GB', '100.0 GB'])
  expect(text()).toContain('Only Qwen3.5 4B is listed. Bigger models need an Apple Silicon Mac. A model may use up to about 19.2 GB of your memory, which is 60%.')
  expect(container.querySelector('details li').textContent).toBe('Qwen3-Coder 30B A3B · 18.6 GBmaker/modelNeeds an Apple Silicon Mac.')
})

it('says how much room to free when the disk is full, and offers no button that cannot work', async () => {
  await render({
    computer: computer({ memoryGb: 32, budgetGb: 19.2, freeDiskGb: 1.2 }),
    busy: false,
    models: [middle({ fitsDisk: false, needDiskGb: 13.6 }), small({ fitsDisk: false, needDiskGb: 4.7 })],
  })
  expect(text()).toContain('Not enough free disk. Free up at least 3.5 GB to download Qwen3.5 4B. Then press Check this computer.')
  expect(row('GPT-OSS 20B').querySelector('.bm-status').textContent).toBe('Not enough free disk. Needs 13.6 GB free, you have 1.2 GB.')
  expect(state(row('GPT-OSS 20B'))).toBe('Not enough disk space')
  expect(buttons(row('GPT-OSS 20B')).map(button => [button.textContent, button.disabled])).toEqual([['Download', true]])
})

it('says why no model runs here, and still shows what the computer has', async () => {
  await render({ computer: computer({ chip: 'Apple M1', memoryGb: 4, budgetGb: 2.4, blocked: 'A local model needs at least 8 GB of memory. This computer has 4 GB.' }), busy: false, models: [] })
  expect([...container.querySelectorAll('.bm-facts dd')].map(each => each.textContent)).toEqual(['Apple M1', '4 GB', '412.0 GB'])
  expect(text()).toContain('A local model needs at least 8 GB of memory. This computer has 4 GB. Free online models and subscriptions are still available.')
  expect(container.querySelector('.bm-list')).toBeNull()
  expect(text()).not.toContain('Models for this computer')
  expect(text()).toContain('Your own')
})

it('reads the computer again when asked, and says what changed', async () => {
  vi.useFakeTimers()
  const view = { computer: computer(), busy: false, models: [small({ inUse: true, ...onDisk(2.7) })] }
  await render(view)
  const check = () => buttons(container.querySelector('.bm-machine'))[0]
  expect(check().textContent).toBe('Check this computer')

  // Nothing changed.
  await press(check())
  expect(onCheck).toHaveBeenCalledTimes(1)
  expect(check().textContent).toBe('Checking…')
  expect(check().disabled).toBe(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(600) })
  expect(check().textContent).toBe('Check this computer')
  expect(check().disabled).toBe(false)
  expect(container.querySelector('.bm-checked').textContent).toMatch(/^Checked at \d{1,2}:\d{2}.*\. Nothing changed\.$/)
  expect(said()).toBe(container.querySelector('.bm-checked').textContent)

  // The disk has less room now: the new reading arrives while it checks.
  await press(check())
  await render({ ...view, computer: computer({ freeDiskGb: 393.4 }) })
  await act(async () => { await vi.advanceTimersByTimeAsync(600) })
  expect(container.querySelector('.bm-checked').textContent).toMatch(/^Checked at .*\. Free disk is now 393\.4 GB \(was 412\.0 GB\)\.$/)
  expect([...container.querySelectorAll('.bm-facts dd')].map(each => each.textContent)).toEqual(['Apple M2 Max', '96 GB', '393.4 GB'])

  // It could not be read.
  onCheck.mockRejectedValueOnce(new Error('The app is closing.'))
  await press(check())
  await act(async () => { await vi.advanceTimersByTimeAsync(600) })
  expect(container.querySelector('.bm-checked[role="alert"]').textContent).toBe('Could not check this computer. The app is closing.')
  expect(check().disabled).toBe(false)
})

it('says once when a download ended, for people who cannot see the row change', async () => {
  const downloading = { computer: computer(), busy: true, models: [large({ recommended: true, haveGb: 18, download: { state: 'running', percent: 97 } }), small({ inUse: true, ...onDisk(2.7) })] }
  await render(downloading)
  expect(said()).toBe('')
  await render({ computer: computer(), busy: false, models: [large({ recommended: true, inUse: true, ...onDisk(18.6) }), small(onDisk(2.7))] })
  expect(said()).toBe('Qwen3-Coder 30B A3B is ready and in use.')

  await render(downloading)
  await render({ computer: computer(), busy: false, models: [large({ recommended: true, haveGb: 18, download: { state: 'paused', percent: 97 } }), small({ inUse: true, ...onDisk(2.7) })] })
  expect(said()).toBe('Download of Qwen3-Coder 30B A3B paused.')
})

it('says the free disk is unknown when it could not be read', async () => {
  const { freeDiskGb: _unknown, ...unknown } = computer()
  await render({ computer: unknown, busy: false, models: [small({ recommended: true })] })
  expect([...container.querySelectorAll('.bm-facts dd')].map(each => each.textContent)).toEqual(['Apple M2 Max', '96 GB', 'Unknown'])
  expect(text()).toContain('Free disk could not be read. Downloads are still allowed.')
  expect(buttons(row('Qwen3.5 4B')).map(each => each.textContent)).toEqual(['Download'])
})

it('issues, copies and revokes a separate local inference reservation from Models', async () => {
  const connection = { origin: 'http://127.0.0.1:3171', key: 'ordinary-key' }
  const lease = { id: 'reservation', model: small().id, expiresAt: Date.now() + 60_000, requestsLeft: 8 }
  let active = null
  let reservationChanged
  const api = {
    status: vi.fn(async () => connection),
    reservation: vi.fn(async () => active),
    onReservationChanged: listener => {
      reservationChanged = listener
      return () => { reservationChanged = undefined }
    },
    reserve: vi.fn(async () => {
      active = lease
      reservationChanged?.()
      return { ...lease, origin: connection.origin, key: 'reservation-key' }
    }),
    revokeReservation: vi.fn(async id => {
      if (active?.id !== id) return false
      active = null
      reservationChanged?.()
      return true
    }),
  }
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('runtimeInference', api)
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    await render({ computer: computer(), busy: false, models: [small({ inUse: true, ...onDisk(2.7) })] })
    const control = [...container.querySelectorAll('.bm-row')].find(each => each.querySelector('strong')?.textContent === 'Local inference API')
    const button = label => [...control.querySelectorAll('button')].find(button => button.textContent === label)
    await act(async () => control.querySelector('summary').click())
    await press(button('Reserve local capacity'))
    expect(control.querySelector('summary').textContent).toBe('Inference reservations · Active')
    expect(control.textContent).toContain('8 requests left')
    expect(control.textContent).not.toContain('reservation-key')
    await press(button('Copy reservation key'))
    expect(writeText).toHaveBeenCalledWith('reservation-key')
    await press(button('Revoke reservation'))
    expect(api.revokeReservation).toHaveBeenCalledExactlyOnceWith(lease.id)
    expect(control.querySelector('summary').textContent).toBe('Inference reservations')
    expect(button('Copy reservation key')).toBeUndefined()
    expect(button('Test connection').disabled).toBe(false)
  } finally {
    if (previous === undefined) delete navigator.clipboard
    else Object.defineProperty(navigator, 'clipboard', previous)
  }
})

it('estimates the cost of a closed reservation from Models and clears rates for the next receipt', async () => {
  const observed = (id, state = 'ended', tokenUsage = { counted: 1, unreported: 0, input: 250_000, output: 125_000 }) => ({
    sha256: 'a'.repeat(64), receipt: { version: 1, pendingRequests: 0, usage: {
      id, model: small().id, state, admitted: 3, completed: 1, failed: 1, cancelled: 1, upstreamRequests: 3,
      upstreamElapsedMs: 50, tokenUsage,
    } },
  })
  const first = observed('first-reservation')
  const original = JSON.stringify(first)
  const reservationUsage = vi.fn().mockResolvedValueOnce(first)
    .mockResolvedValueOnce(observed('new-reservation'))
    .mockResolvedValueOnce(observed('partial', 'ended', { counted: 0, unreported: 1, input: 0, output: 0 }))
  vi.stubGlobal('runtimeInference', { status: async () => null, reservation: async () => null, reservationUsage })
  await render({ computer: computer(), busy: false, models: [small({ inUse: true, ...onDisk(2.7) })] })
  const panel = [...container.querySelectorAll('details')].find(each => each.querySelector('summary')?.textContent === 'Last reservation usage')
  await press(panel.querySelector('summary'))
  const fields = () => [...panel.querySelectorAll('fieldset input')]
  const enter = (input, value) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(panel.querySelector('legend').textContent).toBe('Cost estimate for completed generations')
  expect(panel.textContent).toContain('Failed or cancelled requests may also consume resources.')
  expect(fields().map(input => input.value)).toEqual(['', '', ''])
  const [currency, input, output] = fields()
  await enter(currency, 'USD')
  await enter(input, '.40')
  expect(panel.querySelector('output').textContent).toBe('')
  await enter(output, '1.20')
  expect(panel.querySelector('output').textContent).toBe('USD 0.25')
  expect(JSON.stringify(first)).toBe(original)

  const refresh = [...panel.querySelectorAll('button')].find(button => button.textContent === 'Refresh reservation usage')
  await press(refresh)
  expect(panel.textContent).toContain('new-reservation')
  expect(fields().map(input => input.value)).toEqual(['', '', ''])
  expect(panel.querySelector('output').textContent).toBe('')
  await press(refresh)
  expect(panel.textContent).toContain('Input and output token counts are required for every completed generation.')
  expect(panel.querySelector('output')).toBeNull()
})
