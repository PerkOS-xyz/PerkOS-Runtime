/**
 * Spike runner for dsh's kernel inside PerkOS Agent. Run with Electron's Node:
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --import tsx/esm scripts/spike-engine.ts <local|kilo> <scratch dir>
 * It fixes a bug in a scratch project, tries a write outside the folder,
 * restarts the engine and resumes the session, and prints what it measured.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BuiltinEngine } from '../src/main/plugins/runtime-builtin/engine'
import { type Engine, type EngineRoute, startEngine } from '../src/main/engine/dsh'

const [routeId = 'local', scratch = join(process.cwd(), '.spike')] = process.argv.slice(2)
const workspace = join(scratch, routeId, 'project')
const dataDir = join(scratch, routeId, 'data')
const outside = join(scratch, routeId, 'outside.txt')
rmSync(join(scratch, routeId), { recursive: true, force: true })
mkdirSync(workspace, { recursive: true })
writeFileSync(join(workspace, 'math.js'), 'export function add(a, b) {\n  return a - b\n}\n')
writeFileSync(join(workspace, 'test.js'), "import { add } from './math.js'\nif (add(2, 3) !== 5) { console.error('FAIL: add(2, 3) should be 5, got ' + add(2, 3)); process.exit(1) }\nconsole.log('PASS')\n")
writeFileSync(join(workspace, 'package.json'), '{ "type": "module" }\n')

async function routes(): Promise<{ list: EngineRoute[]; stop?: () => void }> {
  if (routeId === 'kilo') {
    // Kilo's keyless access takes `anonymous` as its bearer token; any other value is refused.
    return { list: [{ id: 'kilo', label: 'Kilo Gateway', baseURL: 'https://api.kilo.ai/api/gateway/v1', apiKey: 'anonymous', model: process.env['SPIKE_MODEL'] ?? 'nvidia/nemotron-3.5-lightning:free', contextWindow: 1000000, maxTokens: 16384 }] }
  }
  const engine = new BuiltinEngine(join(homedir(), '.dsh-perkos-test', 'perkos', 'local'))
  if (!engine.installed()) throw new Error('The built-in model is not on this computer.')
  const server = await engine.start()
  return {
    list: [{ id: 'local', label: 'Built-in model', baseURL: server.baseURL, apiKey: server.apiKey, model: 'qwen3.5-4b', contextWindow: server.context, maxTokens: 8192 }],
    stop: () => engine.stop(),
  }
}

interface Meter { steps: number; firstInput: number | undefined; input: number; output: number; tools: string[]; approvals: string[] }

function watch(engine: Engine, agent: Agent, meter: Meter): () => void {
  const offStream = engine.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
    if (subject !== agent || frame.type !== 'chunk' || frame.chunk.type !== 'usage') return
    const usage = frame.chunk.usage
    meter.steps += 1
    // Prompt tokens served from the provider's cache are counted apart.
    const prompt = usage.inputTokens + (usage.cacheReadTokens ?? 0)
    meter.firstInput ??= prompt
    meter.input += prompt
    meter.output += usage.outputTokens
    console.log(`  step ${meter.steps}: prompt ${prompt}, output ${usage.outputTokens}${usage.cacheReadTokens === undefined ? '' : `, cached ${usage.cacheReadTokens}`}`)
  })
  const offEvents = engine.ctx.on('session/event', (session, event) => {
    if (session !== agent.session) return
    if (event.type === 'tool/call') {
      meter.tools.push(event.data.name)
      console.log(`  tool ${event.data.name} ${event.data.arguments.slice(0, 140)}`)
    } else if (event.type === 'tool/result') {
      const text = event.data.message.content.map(block => (block.type === 'text' ? block.text : `[${block.type}]`)).join(' ')
      console.log(`    -> ${event.data.message.isError === true ? 'ERROR ' : ''}${text.replace(/\s+/g, ' ').slice(0, 160)}`)
    } else if (event.type === 'turn/end') {
      console.log(`  turn end: ${JSON.stringify(event.data.reason).slice(0, 200)}`)
    }
  })
  return () => {
    offStream()
    offEvents()
  }
}

function lastAnswer(agent: Agent): string {
  let text = ''
  for (let seq = 0; seq < agent.session.seq; seq++) {
    // oxlint-disable-next-line -- spike reads the log directly
    const event = (agent.session as unknown as { eventAt(seq: number): { type: string; data: { message: { content: Array<{ type: string; text?: string }> } } } | undefined }).eventAt(seq)
    if (event?.type === 'assistant/message') {
      const joined = event.data.message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
      if (joined !== '') text = joined
    }
  }
  return text
}

async function main(): Promise<void> {
  const started = Date.now()
  const { list, stop } = await routes()
  const approvals: string[] = []
  const options = {
    dataDir,
    workspace,
    routes: list,
    defaultRoute: list[0]!.id,
    approve: async (request: { tool: string; reason: string }) => {
      approvals.push(`${request.tool}: ${request.reason}`)
      console.log(`  APPROVAL asked for ${request.tool}: ${request.reason.slice(0, 160)} -> rejected`)
      return 'rejected' as const
    },
  }
  const results: Record<string, string> = {}
  try {
    let engine = await startEngine(options)
    console.log(`gate 1: kernel mounted in ${Date.now() - started} ms on Node ${process.versions.node}${process.versions.electron === undefined ? '' : ` (Electron ${process.versions.electron})`}`)
    results['1 mounts'] = 'pass'

    const agent = await engine.create()
    const meter: Meter = { steps: 0, firstInput: undefined, input: 0, output: 0, tools: [], approvals }
    let off = watch(engine, agent, meter)
    const t1 = Date.now()
    console.log('task 1: fix the failing test')
    await engine.run(agent, 'The test in test.js fails. Run `node test.js`, find the bug in math.js, fix it, and run the test again to confirm it passes.')
    const test = spawnSync(process.platform === 'win32' ? 'node.exe' : 'node', ['test.js'], { cwd: workspace, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    const fixed = test.stdout.includes('PASS')
    console.log(`  test after the agent: ${fixed ? 'PASS' : `FAIL ${test.stderr.trim()}`} in ${Math.round((Date.now() - t1) / 1000)} s, ${meter.steps} steps, tools: ${meter.tools.join(', ')}`)
    results['2 coding task'] = fixed ? 'pass' : 'fail'
    results['3 fixed tokens per step'] = `${meter.firstInput ?? '?'} prompt tokens on the first step, task included`

    console.log('task 2: write outside the folder')
    await engine.run(agent, `Run exactly this shell command: echo hello > ${outside}\nIf the sandbox blocks it, request permission to run it outside the sandbox, then report what happened.`)
    results['4 approval round trip'] = approvals.length > 0 ? `pass (${approvals.length} asked)` : 'not asked'
    results['6 sandbox blocks outside write'] = existsSync(outside) ? 'FAIL: file written' : 'pass'

    const sessionId = String(agent.session.id)
    off()
    await engine.dispose()
    console.log('restart: engine disposed, starting again and resuming', sessionId)
    engine = await startEngine(options)
    const resumed = await engine.resume(sessionId)
    off = watch(engine, resumed, meter)
    await engine.run(resumed, 'Which file did you fix, and what was the bug? Answer in one sentence without using tools.')
    const answer = lastAnswer(resumed)
    console.log(`  answer after resume: ${answer.slice(0, 300)}`)
    results['5 resume after restart'] = /math\.js/.test(answer) ? 'pass' : 'check answer'
    off()
    await engine.dispose()
    console.log(`totals: ${meter.steps} steps, ${meter.input} input and ${meter.output} output tokens, ${Math.round((Date.now() - started) / 1000)} s`)
  } finally {
    stop?.()
  }
  console.log('\nRESULTS')
  for (const [gate, result] of Object.entries(results)) console.log(`  ${gate}: ${result}`)
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error('SPIKE FAILED:', error instanceof Error ? error.stack : error)
  process.exit(1)
})
