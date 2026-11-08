/**
 * Spike check inside the running app: with `PERKOS_ENGINE_SPIKE=1`, the main
 * process mounts dsh's kernel beside the core and has it fix a failing test in
 * a scratch project, logging each step. Nothing reaches the window.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startEngine } from './dsh'

/**
 * @param dataDir - the app's data folder; the scratch project goes under it.
 */
export async function runEngineSpike(dataDir: string): Promise<void> {
  const root = join(dataDir, 'engine-spike')
  const workspace = join(root, 'project')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'math.js'), 'export function add(a, b) {\n  return a - b\n}\n')
  writeFileSync(join(workspace, 'test.js'), "import { add } from './math.js'\nif (add(2, 3) !== 5) { console.error('FAIL'); process.exit(1) }\nconsole.log('PASS')\n")
  writeFileSync(join(workspace, 'package.json'), '{ "type": "module" }\n')

  const started = Date.now()
  const engine = await startEngine({
    dataDir: root,
    workspace,
    // Kilo's keyless access takes `anonymous` as its bearer token.
    routes: [{ id: 'kilo', label: 'Kilo Gateway', baseURL: 'https://api.kilo.ai/api/gateway/v1', apiKey: 'anonymous', model: 'nvidia/nemotron-3.5-lightning:free', contextWindow: 1000000, maxTokens: 16384 }],
    defaultRoute: 'kilo',
    approve: async () => 'rejected',
  })
  console.log(`[engine-spike] kernel mounted in the app in ${Date.now() - started} ms`)
  const agent = await engine.create()
  const off = engine.ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'tool/call') console.log(`[engine-spike] tool ${event.data.name}`)
  })
  await engine.run(agent, 'The test in test.js fails. Run `node test.js`, fix the bug in math.js, and run the test again.')
  off()
  const fixed = readFileSync(join(workspace, 'math.js'), 'utf8').includes('a + b')
  console.log(`[engine-spike] ${fixed ? 'PASS' : 'FAIL'}: math.js ${fixed ? 'fixed' : 'not fixed'} in ${Date.now() - started} ms`)
  await engine.dispose()
}
