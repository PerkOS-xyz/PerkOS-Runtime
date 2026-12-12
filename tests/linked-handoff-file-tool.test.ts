import { expect, it, vi } from 'vitest'
import { LINKED_HANDOFF_FILE_TOOL, linkedHandoffFileTool } from '../src/main/engine/linked-handoff-file-tool'
import { FOLDER_DELIVERY_BYTES } from '../src/shared/folder-delivery'

type FileTool = ReturnType<typeof linkedHandoffFileTool>
type FilePage = { offset: number; nextOffset: number | null; text: string }

const running = () => new AbortController().signal

function invoke(tool: FileTool, input: unknown, signal = running()) {
  return tool.execute(input, { signal } as Parameters<FileTool['execute']>[1])
}

async function page(tool: FileTool, input: unknown): Promise<FilePage> {
  const result = await invoke(tool, input)
  expect(typeof result).toBe('string')
  return JSON.parse(result as string)
}

it('returns the unchanged UTF-8 file in byte pages without splitting characters', async () => {
  const first = 'a'.repeat(767)
  const second = '🙂' + 'b'.repeat(763)
  const last = 'é漢\t\n'
  const read = vi.fn(async () => Buffer.from(first + second + last))
  const tool = linkedHandoffFileTool(read, running())

  expect(LINKED_HANDOFF_FILE_TOOL).toBe('read_handoff_file')
  expect(tool.name).toBe(LINKED_HANDOFF_FILE_TOOL)
  expect(await page(tool, {})).toEqual({ offset: 0, nextOffset: 767, text: first })
  expect(await page(tool, { offset: 767 })).toEqual({ offset: 767, nextOffset: 1534, text: second })
  expect(await page(tool, { offset: 1534 })).toEqual({ offset: 1534, nextOffset: null, text: last })
  expect(read).toHaveBeenCalledTimes(3)
})

it('caps an ASCII page at exactly 768 bytes', async () => {
  const text = 'x'.repeat(768)
  const tool = linkedHandoffFileTool(async () => Buffer.from(text + 'tail'), running())
  expect(await page(tool, { offset: 0 })).toEqual({ offset: 0, nextOffset: 768, text })
  expect(await page(tool, { offset: 768 })).toEqual({ offset: 768, nextOffset: null, text: 'tail' })
})

it.each([
  ['negative offset', { offset: -1 }],
  ['fractional offset', { offset: 1.5 }],
  ['unsafe offset', { offset: Number.MAX_SAFE_INTEGER + 1 }],
  ['string offset', { offset: '0' }],
  ['extra argument', { offset: 0, path: 'elsewhere.md' }],
  ['array arguments', []],
  ['null arguments', null],
] as const)('rejects %s before asking for file bytes', async (_name, input) => {
  const read = vi.fn(async () => Buffer.from('Unavailable proof'))
  const tool = linkedHandoffFileTool(read, running())
  await expect(invoke(tool, input)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
})

it.each([2, 3, 4, 7])('rejects byte offset %i inside a character or past the end', async offset => {
  const text = 'A🙂Z'
  const tool = linkedHandoffFileTool(async () => Buffer.from(text), running())
  const result = invoke(tool, { offset })
  await expect(result).rejects.toThrow()
  await expect(result).rejects.not.toThrow(text)
})

it.each([
  ['invalid UTF-8', Buffer.from([0xc3, 0x28])],
  ['NUL', Buffer.from([0])],
] as const)('does not reveal the first page of a file with %s in a later page', async (_name, tail) => {
  const secret = 'Protected mock content'
  const bytes = Buffer.concat([Buffer.from(secret.padEnd(800, 'x')), tail])
  const tool = linkedHandoffFileTool(async () => bytes, running())
  const result = invoke(tool, {})
  await expect(result).rejects.toThrow()
  await expect(result).rejects.not.toThrow(secret)
})

it('requires fresh authority for every page', async () => {
  const first = 'a'.repeat(768)
  const secret = 'Only visible while permitted'
  let allowed = true
  const read = vi.fn(async () => allowed ? Buffer.from(first + secret) : undefined)
  const tool = linkedHandoffFileTool(read, running())
  expect(await page(tool, {})).toEqual({ offset: 0, nextOffset: 768, text: first })

  allowed = false
  const result = invoke(tool, { offset: 768 })
  await expect(result).rejects.toThrow()
  await expect(result).rejects.not.toThrow(secret)
  expect(read).toHaveBeenCalledTimes(2)
})

it('handles an empty file and rejects reads above the saved delivery size limit', async () => {
  const bytes = Buffer.alloc(FOLDER_DELIVERY_BYTES + 1, 'x')
  const read = vi.fn().mockResolvedValueOnce(Buffer.alloc(0))
    .mockResolvedValueOnce(bytes.subarray(0, FOLDER_DELIVERY_BYTES)).mockResolvedValueOnce(bytes)
  const tool = linkedHandoffFileTool(read, running())

  expect(await page(tool, {})).toEqual({ offset: 0, nextOffset: null, text: '' })
  expect(await page(tool, {})).toEqual({ offset: 0, nextOffset: 768, text: 'x'.repeat(768) })
  await expect(invoke(tool, {})).rejects.toThrow()
})

it('treats an unavailable file as an error without showing upstream details', async () => {
  const secret = 'Sensitive upstream message'
  const read = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(secret))
  const tool = linkedHandoffFileTool(read, running())
  await expect(invoke(tool, {})).rejects.toThrow()
  const result = invoke(tool, {})
  await expect(result).rejects.toThrow()
  await expect(result).rejects.not.toThrow(secret)
})

it.each(['Run', 'call'] as const)('does not read if the %s was already cancelled', async source => {
  const turn = new AbortController()
  const call = new AbortController()
  const read = vi.fn(async () => Buffer.from('Cancelled mock content'))
  const tool = linkedHandoffFileTool(read, turn.signal)

  const cancel = source === 'Run' ? turn : call
  cancel.abort()
  await expect(invoke(tool, {}, call.signal)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
})

it.each(['Run', 'call'] as const)('rejects late bytes if the %s is cancelled during a read', async source => {
  const turn = new AbortController()
  const call = new AbortController()
  let entered!: (signal: AbortSignal) => void
  let finish!: (bytes: Buffer) => void
  const opening = new Promise<AbortSignal>(resolve => { entered = resolve })
  const finished = new Promise<Buffer>(resolve => { finish = resolve })
  const read = vi.fn((signal: AbortSignal) => {
    entered(signal)
    return finished
  })
  const secret = 'Late mock content'
  const tool = linkedHandoffFileTool(read, turn.signal)

  const result = invoke(tool, {}, call.signal)
  const denied = expect(result).rejects.toThrow()
  const effective = await opening
  const cancel = source === 'Run' ? turn : call
  cancel.abort()
  expect(effective.aborted).toBe(true)
  finish(Buffer.from(secret))
  await denied
  await expect(result).rejects.not.toThrow(secret)
})
