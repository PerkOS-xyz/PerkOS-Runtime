import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DshKernel } from '../src/main/engine/dsh'

it('gives each session its own temporary environment and grants only its folder; Full access stays unchanged', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-session-temp-')))
  const kernel = await DshKernel.start(join(dir, 'data'))
  try {
    const route = { id: 'test', label: 'Test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const folder = join(dir, 'work')
    mkdirSync(folder)
    const first = await kernel.open(undefined, folder, route)
    const second = await kernel.open(undefined, folder, route)
    const shell = kernel.ctx.get('shell')!
    const resolve = (agent: typeof first) => shell.resolve({ command: 'env', sandboxPolicy: kernel.ctx.get('sandboxPolicy')!.resolve({ session: agent.session }) })
    kernel.setAccess(first, 'ask')
    kernel.setAccess(second, 'confined')
    const a = resolve(first)
    const b = resolve(second)
    const temp = a.env!['TMPDIR']!
    expect(dirname(temp)).toBe(join(dir, 'data-worktrees', '.runtime', 'scratch'))
    expect(statSync(temp).isDirectory()).toBe(true)
    expect(a.env).toMatchObject({ TMPDIR: temp, TMP: temp, TEMP: temp })
    const child = kernel.ctx.get('subprocess')!.spawn({
      argv: ['/bin/sh', '-c', 'printf "%s|%s|%s" "$TMPDIR" "$TMP" "$TEMP"'],
      cwd: folder, env: a.env, graceMs: 1000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    await child.done
    expect(output).toBe(`${temp}|${temp}|${temp}`)
    expect(b.env).toMatchObject({ TMPDIR: b.env!['TMPDIR'], TMP: b.env!['TMPDIR'], TEMP: b.env!['TMPDIR'] })
    expect(b.env!['TMPDIR']).not.toBe(temp)
    expect(statSync(b.env!['TMPDIR']!).isDirectory()).toBe(true)
    expect(resolve(first).env).toEqual(a.env)
    expect(a.sandboxPolicy?.additionalWritableRoots).toEqual([temp])
    expect(b.sandboxPolicy?.additionalWritableRoots).toEqual([b.env!['TMPDIR']])
    kernel.setAccess(first, 'full')
    expect(resolve(first).env).toBeUndefined()
    expect(resolve(first).sandboxPolicy?.additionalWritableRoots).toBeUndefined()
    kernel.setAccess(first, 'ask')
    expect(resolve(first).env).toEqual(a.env)
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('registers provider effort levels with the engine adapter', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-effort-profile-')))
  const kernel = await DshKernel.start(dir)
  try {
    const route = { id: 'free-openrouter', label: 'OpenRouter', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'thinking', contextWindow: 32768, maxTokens: 4096, effortLevels: ['none', 'low', 'high'] }
    await expect(kernel.open(undefined, dir, route)).resolves.toBeDefined()
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('reports execution from a process exit even when the sandbox flags its stderr', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-command-result-')))
  const kernel = await DshKernel.start(dir)
  try {
    const route = { id: 'test', label: 'Test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const agent = await kernel.open(undefined, dir, route)
    vi.spyOn(agent, 'followup').mockImplementation(() => {
      kernel.ctx.emit('tools/result', { agent, name: 'bash', signal: new AbortController().signal } as never, {
        value: { exitCode: 1, stderr: 'Operation not permitted', sandbox: { denied: true } },
      } as never)
    })
    const onEvent = vi.fn()
    await kernel.turn(agent, { route, persona: '', text: 'Run checks', access: 'ask', signal: new AbortController().signal, onEvent, ask: async () => false })
    expect(onEvent.mock.calls.map(([event]) => event).filter(event => event.type === 'command')).toEqual([{ type: 'command', outcome: 'ran' }])
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('registers a command only in its engine seat for one turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-engine-seat-'))
  const kernel = await DshKernel.start(dir)
  try {
    const route = { id: 'test', label: 'Test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const first = await kernel.open(undefined, dir, route)
    const other = await kernel.open(undefined, dir, route)
    const name = 'perkos_fixture_trim'
    const signal = new AbortController().signal
    const invoke = vi.fn(async () => 'trimmed')
    let result: Promise<unknown> | undefined
    vi.spyOn(first, 'followup').mockImplementation(() => {
      const registration = kernel.ctx.tools.get(name, first)
      expect(registration).toBeDefined()
      expect(kernel.ctx.tools.get(name, other)).toBeUndefined()
      expect(kernel.ctx.tools.get(name)).toBeUndefined()
      result = registration!.execute({}, { signal } as never)
    })
    await kernel.turn(first, { route, persona: '', text: 'Trim', access: 'confined', signal,
      commands: { [name]: invoke }, onEvent: () => {}, ask: async () => false })
    await expect(result).resolves.toBe('trimmed')
    expect(invoke).toHaveBeenCalledWith(signal)
    expect(kernel.ctx.tools.get(name, first)).toBeUndefined()
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
