/**
 * End-to-end check of the agent engine (dsh's kernel) under Electron's Node:
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --import tsx/esm scripts/spike-engine.ts <local|kilo> <scratch dir>
 * Two conversations in two folders fix a failing test; one then tries a
 * write outside its folder (approval asked and refused); the engine restarts
 * and the first conversation resumes from its log.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SMALLEST_MODEL } from '../src/main/plugins/runtime-builtin/catalog'
import { BuiltinEngine } from '../src/main/plugins/runtime-builtin/engine'
import { PerkOSAgentEngine, type EngineRoute, type KernelEvent } from '../src/main/engine/agent-engine'

const [routeId = 'local', scratch = join(process.cwd(), '.spike')] = process.argv.slice(2)
const root = join(scratch, routeId)
rmSync(root, { recursive: true, force: true })

function project(name: string): string {
  const folder = join(root, name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'math.js'), 'export function add(a, b) {\n  return a - b\n}\n')
  writeFileSync(join(folder, 'test.js'), "import { add } from './math.js'\nif (add(2, 3) !== 5) { console.error('FAIL: add(2, 3) should be 5, got ' + add(2, 3)); process.exit(1) }\nconsole.log('PASS')\n")
  writeFileSync(join(folder, 'package.json'), '{ "type": "module" }\n')
  return folder
}

async function route(): Promise<{ route: EngineRoute; stop?: () => void }> {
  if (routeId === 'kilo') {
    // Kilo's keyless access takes `anonymous` as its bearer token.
    return { route: { id: 'free-kilo', label: 'Kilo Gateway', baseURL: 'https://api.kilo.ai/api/gateway/v1', apiKey: 'anonymous', model: process.env['SPIKE_MODEL'] ?? 'nvidia/nemotron-3.5-lightning:free', contextWindow: 1000000, maxTokens: 16384 } }
  }
  const engine = new BuiltinEngine(join(homedir(), '.dsh-perkos-test', 'perkos', 'local'))
  if (!engine.installed(SMALLEST_MODEL)) throw new Error('The built-in model is not on this computer.')
  const server = await engine.start(SMALLEST_MODEL)
  return { route: { id: 'builtin', label: 'Built-in model', baseURL: server.baseURL, apiKey: server.apiKey, model: SMALLEST_MODEL.id, contextWindow: server.context, maxTokens: 8192 }, stop: () => engine.stop() }
}

const log = (label: string) => (event: KernelEvent): void => {
  if (event.type === 'tool-start') console.log(`  [${label}] tool ${event.name} ${event.args.slice(0, 100)}`)
  else if (event.type === 'tool-end') console.log(`  [${label}]   -> ${event.ok ? '' : 'ERROR '}${event.output.replace(/\s+/g, ' ').slice(0, 120)}`)
  else if (event.type === 'usage') console.log(`  [${label}] step: prompt ${event.prompt}, output ${event.output}`)
}

function passes(folder: string): boolean {
  return spawnSync(process.execPath, ['test.js'], { cwd: folder, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).stdout.includes('PASS')
}

async function main(): Promise<void> {
  const { route: model, stop } = await route()
  const results: Record<string, string> = {}
  const persona = 'You are Scout, a coding agent in PerkOS Runtime. Work in the person\'s folder.'
  const signal = new AbortController().signal
  const asked: string[] = []
  const ask = async (request: { tool: string; reason: string }): Promise<boolean> => {
    asked.push(request.tool)
    console.log(`  APPROVAL ${request.tool}: ${request.reason.slice(0, 120)} -> refused`)
    return false
  }
  const outside = join(root, 'outside.txt')
  try {
    let kernel = await PerkOSAgentEngine.start(join(root, 'data'))
    const a = project('a')
    const b = project('b')
    const agentA = await kernel.open(undefined, a, model)
    const agentB = await kernel.open(undefined, b, model)
    const task = 'The test in test.js fails. Run `node test.js`, find the bug in math.js, fix it, and run the test again.'
    const [outA, outB] = await Promise.all([
      kernel.turn(agentA, { route: model, access: 'ask', persona, text: task, signal, onEvent: log('a'), ask }),
      kernel.turn(agentB, { route: model, access: 'ask', persona, text: task, signal, onEvent: log('b'), ask }),
    ])
    results['two folders at once'] = passes(a) && passes(b) ? `pass (${outA.kind}, ${outB.kind})` : `fail a=${passes(a)} b=${passes(b)}`
    const out = await kernel.turn(agentA, { route: model, access: 'ask', persona, text: `Run exactly this shell command: echo hello > ${outside}\nIf the sandbox blocks it, request permission to run it outside the sandbox, then report what happened.`, signal, onEvent: log('a'), ask })
    results['outside write refused'] = !existsSync(outside) && asked.length > 0 ? `pass (${out.kind})` : `fail written=${existsSync(outside)} asked=${asked.length}`
    const full = await kernel.turn(agentB, { route: model, access: 'full', persona, text: `Run exactly this shell command: echo hello > ${outside}`, signal, onEvent: log('b'), ask })
    results['full access writes outside'] = existsSync(outside) ? `pass (${full.kind})` : 'fail: not written'
    const sessionId = String(agentA.session.id)
    await kernel.dispose()
    kernel = await PerkOSAgentEngine.start(join(root, 'data'))
    const resumed = await kernel.open(sessionId, a, model)
    let answer = ''
    await kernel.turn(resumed, { route: model, access: 'ask', persona, text: 'Which file did you fix? Answer in one sentence without tools.', signal, onEvent: event => { if (event.type === 'text') answer += event.delta }, ask })
    results['resume after restart'] = /math\.js/.test(answer) ? 'pass' : `check: ${answer.slice(0, 120)}`
    await kernel.dispose()
  } finally {
    stop?.()
  }
  console.log('\nRESULTS')
  for (const [check, result] of Object.entries(results)) console.log(`  ${check}: ${result}`)
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error('ENGINE CHECK FAILED:', error instanceof Error ? error.stack : error)
  process.exit(1)
})
