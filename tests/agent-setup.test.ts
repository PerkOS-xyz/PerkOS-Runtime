import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { agentLaunch } from '../src/main/agent-launch'
import { agentSetup } from '../src/shared/agent-setup'

const launch = {
  command: '/Applications/PerkOS Bot.app/Contents/MacOS/PerkOS Bot',
  script: '/Applications/PerkOS Bot.app/Contents/Resources/app.asar.unpacked/out/coordinator/index.cjs',
  port: 4812,
}
const stdio = (profile: string) => ({
  command: launch.command,
  args: [launch.script, '4812', profile],
  env: { ELECTRON_RUN_AS_NODE: '1' },
})

it('maps the installed app and its unpacked entry to an executable and arguments', () => {
  expect(agentLaunch(launch.command, '/Applications/PerkOS Bot.app/Contents/Resources/app.asar', 4812)).toEqual({
    ...launch,
    script: join('/Applications/PerkOS Bot.app/Contents/Resources/app.asar.unpacked', 'out', 'coordinator', 'index.cjs'),
  })
  expect(agentLaunch(launch.command, 'checkout', 3170).script).toBe(join('checkout', 'out', 'coordinator', 'index.cjs'))
})

it('formats Claude Code user JSON, Codex TOML, OpenClaw JSON and generic stdio', () => {
  const claude = agentSetup(launch, 'claude')
  expect(claude.file).toBe('~/.claude.json')
  expect(JSON.parse(claude.config)).toEqual({ mcpServers: { perkos: { type: 'stdio', ...stdio('claude') } } })

  const codex = agentSetup({ ...launch, command: 'C:\\Program Files\\PerkOS Bot.exe' }, 'codex')
  expect(codex.file).toBe('~/.codex/config.toml')
  expect(codex.config.split('\n')).toEqual([
    '[mcp_servers.perkos]',
    'command = ' + JSON.stringify('C:\\Program Files\\PerkOS Bot.exe'),
    'args = ' + JSON.stringify(stdio('codex').args),
    'tool_timeout_sec = 620',
    '[mcp_servers.perkos.env]',
    'ELECTRON_RUN_AS_NODE = "1"',
  ])

  const openclaw = agentSetup(launch, 'openclaw')
  expect(openclaw.file).toBe('~/.openclaw/openclaw.json')
  expect(JSON.parse(openclaw.config)).toEqual({ mcp: { servers: { perkos: { transport: 'stdio', ...stdio('openclaw'), requestTimeoutMs: 620000 } } } })
  expect(JSON.parse(agentSetup(launch, 'other').config)).toEqual(stdio('other'))
})

it('launches the built stdio server with Electron from a standalone installation layout', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perkos MCP '))
  try {
    const executable: string = createRequire(import.meta.url)('electron')
    const app = agentLaunch(executable, join(folder, 'app.asar'), 4812)
    await build({
      configFile: resolve('coordinator.vite.config.ts'),
      build: { outDir: join(folder, 'app.asar.unpacked', 'out', 'coordinator'), emptyOutDir: true },
      logLevel: 'silent',
    })
    const { command, args, env } = JSON.parse(agentSetup(app, 'claude').config).mcpServers.perkos
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
    const child = spawnSync(command, args, { cwd: folder, input, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 5000 })
    expect(child.error).toBeUndefined()
    expect(child.status, child.stderr).toBe(0)
    const [handshake, list] = child.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(handshake).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })
    const names = list.result.tools.map((tool: { name: string }) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['pair', 'board']))
    expect(names.some((name: string) => /approve|merge/.test(name))).toBe(false)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 15_000)
