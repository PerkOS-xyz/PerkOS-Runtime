import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { PerkOSAgentEngine } from '../src/main/engine/agent-engine'
import { withTaskStep } from '../src/main/core/run-temp'
import { WorkFolder } from '../src/main/core/work-folder'

it('keeps note text out of the session files while the model still gets it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-session-knowledge-'))
  const kernel = await PerkOSAgentEngine.start(dir)
  try {
    const marker = 'quasarnotefixture'
    const ruleMarker = 'nebulanotefixture'
    const title = 'Launch checklist'
    const ruleTitle = 'Release validation'
    const persona = `You are Scout.\n\nWhat you know (the global knowledge notes):\n\n### Notes · ${title}\n${marker}`
    const route = { id: 'builtin', label: 'Built-in', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const modelRequests: string[] = []
    kernel.ctx.on('llm/stream', async function* (options) {
      modelRequests.push(JSON.stringify(options.messages))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const agent = await kernel.open(undefined, dir, route)
    const onEvent = vi.fn()
    const request = { route, access: 'confined' as const, signal: new AbortController().signal, onEvent, ask: async () => false }
    const outcome = await kernel.turn(agent, { ...request, persona, sessionPersona: `You are Scout.\n\n- ${title}`,
      text: `Check the launch.\n\nProject rules\n### Rules · ${ruleTitle}\n${ruleMarker}`, sessionText: `Check the launch.\n\n- ${ruleTitle}` })
    expect(outcome).toEqual({ kind: 'completed' })
    expect(onEvent).toHaveBeenCalledWith({ type: 'text', delta: 'Done.' })
    expect(modelRequests).toHaveLength(1)
    expect(modelRequests[0]).toContain(`### Notes · ${title}\\n${marker}`)
    expect(modelRequests[0]).toContain(`### Rules · ${ruleTitle}\\n${ruleMarker}`)

    const files = readdirSync(join(dir, 'engine', 'sessions'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    expect(files.some(entry => entry.name.endsWith('.jsonl'))).toBe(true)
    const contents = files.map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    const log = contents.join('\n')
    expect(log).toContain(`You are Scout.\\n\\n- ${title}`)
    expect(log).toContain(`Check the launch.\\n\\n- ${ruleTitle}`)
    expect(files.filter((_entry, i) => contents[i]!.includes(marker) || contents[i]!.includes(ruleMarker)).map(entry => entry.name)).toEqual([])

    const sessionId = agent.session.id
    await kernel.close(agent)
    const resumed = await kernel.open(sessionId, dir, route)
    expect(resumed.session.id).toBe(sessionId)
    await expect(kernel.turn(resumed, { ...request, persona: 'You are Scout.', text: 'What was the last request?' })).resolves.toEqual({ kind: 'completed' })
    expect(modelRequests[1]).toContain(`Check the launch.\\n\\n- ${ruleTitle}`)
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('gives each session its own temporary environment and grants only its folder; Full access stays unchanged', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-session-temp-')))
  const kernel = await PerkOSAgentEngine.start(join(dir, 'data'))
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
  const kernel = await PerkOSAgentEngine.start(dir)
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
  const kernel = await PerkOSAgentEngine.start(dir)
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
  const kernel = await PerkOSAgentEngine.start(dir)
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

it('keeps the engine starting when the scratch root beside the data folder cannot be used', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-session-fallback-')))
  const data = join(dir, 'data')
  mkdirSync(data)
  writeFileSync(join(dir, 'data-worktrees'), 'not a folder')
  const kernel = await PerkOSAgentEngine.start(data)
  let temp: string | undefined
  try {
    const route = { id: 'test', label: 'Test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const agent = await kernel.open(undefined, dir, route)
    kernel.setAccess(agent, 'ask')
    const shell = kernel.ctx.get('shell')!
    temp = shell.resolve({ command: 'env', sandboxPolicy: kernel.ctx.get('sandboxPolicy')!.resolve({ session: agent.session }) }).env!['TMPDIR']!
    const scratch = dirname(temp)
    expect(dirname(scratch)).toBe(realpathSync(tmpdir()))
    expect(scratch.startsWith(data + sep)).toBe(false)
    expect(statSync(temp).isDirectory()).toBe(true)
  } finally {
    await kernel.dispose()
    if (temp !== undefined) rmSync(dirname(temp), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('gives a confined command in a task step that step\'s folder on the work disk, granted, and the session folder outside one', async () => {
  // A short path, so the step's folder is short enough to be a TMPDIR.
  const dir = realpathSync(mkdtempSync(join('/tmp', 'pk-')))
  const data = join(dir, 'data')
  mkdirSync(data)
  const kernel = await PerkOSAgentEngine.start(data)
  try {
    const route = { id: 'test', label: 'Test', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test', contextWindow: 32768, maxTokens: 4096 }
    const folder = join(dir, 'work')
    mkdirSync(folder)
    const agent = await kernel.open(undefined, folder, route)
    const resolve = () => kernel.ctx.get('shell')!.resolve({ command: 'env', sandboxPolicy: kernel.ctx.get('sandboxPolicy')!.resolve({ session: agent.session }) })
    const storage = new WorkFolder(data)
    let step: string | undefined
    kernel.ctx.on('llm/stream', async function* () {
      // The command the model would run during the turn.
      const spec = resolve()
      step = spec.env!['TMPDIR']!
      expect(dirname(step)).toBe(storage.taskTmp('task-1'))
      expect(spec.env).toMatchObject({ TMPDIR: step, TMP: step, TEMP: step })
      expect(spec.sandboxPolicy?.additionalWritableRoots).toEqual([step])
      expect(statSync(step).isDirectory()).toBe(true)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const outcome = await withTaskStep('task-1', 'build', () => storage.taskTmp('task-1'), () => kernel.turn(agent, {
      route, access: 'confined', text: 'Check the temporary folder.', persona: '',
      signal: new AbortController().signal, onEvent: () => {}, ask: async () => false,
    }))
    expect(outcome).toEqual({ kind: 'completed' })
    expect(step).toBeDefined()
    await expect.poll(() => existsSync(step!)).toBe(false)
    expect(dirname(resolve().env!['TMPDIR']!)).toBe(join(dir, 'data-worktrees', '.runtime', 'scratch'))
  } finally {
    await kernel.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
