export interface AgentLaunch {
  command: string
  script: string
  port: number
}

export interface AgentPairing {
  id: string
  code: string
  expiresAt: number
}

export interface AgentConnection {
  launch(): Promise<AgentLaunch | undefined>
  pair(): Promise<AgentPairing | undefined>
  test(id: string): Promise<boolean>
}

export const agentClients = {
  claude: 'Claude Code',
  codex: 'Codex',
  openclaw: 'OpenClaw',
  other: 'Other MCP client',
} as const

export type AgentClient = keyof typeof agentClients

export function agentSetup({ command, script, port }: AgentLaunch, client: AgentClient): { file: string; config: string } {
  const args = [script, String(port), client]
  const stdio = { command, args, env: { ELECTRON_RUN_AS_NODE: '1' } }
  const json = (value: unknown): string => JSON.stringify(value, null, 2)
  // Allow a full ten-minute wait_for call, plus time to connect to the app.
  const toolTimeoutSeconds = 620

  switch (client) {
    case 'claude':
      return { file: '~/.claude.json', config: json({ mcpServers: { perkos: { type: 'stdio', ...stdio } } }) }
    case 'codex':
      return {
        file: '~/.codex/config.toml',
        config: [
          '[mcp_servers.perkos]',
          'command = ' + JSON.stringify(command),
          'args = ' + JSON.stringify(args),
          'tool_timeout_sec = ' + toolTimeoutSeconds,
          '[mcp_servers.perkos.env]',
          'ELECTRON_RUN_AS_NODE = "1"',
        ].join('\n'),
      }
    case 'openclaw':
      return { file: '~/.openclaw/openclaw.json', config: json({ mcp: { servers: { perkos: { transport: 'stdio', ...stdio, requestTimeoutMs: toolTimeoutSeconds * 1000 } } } }) }
    case 'other':
      return { file: '', config: json(stdio) }
  }
}
