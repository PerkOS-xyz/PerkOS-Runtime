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

export const agentPermissions = { view: 'Only look', coordinate: 'Coordinate', work: 'Work on tasks' } as const
export type AgentPermission = keyof typeof agentPermissions

export interface ConnectedAgent {
  id: string
  name: string
  permission: AgentPermission
  projectId?: string
  lastCallAt?: number
  manageAgents?: boolean
  removeProjects?: boolean
}

export interface AgentConnection {
  copyInvitation(client: AgentClient, permission: AgentPermission, projectId?: string): Promise<void>
  list?(): Promise<ConnectedAgent[]>
  test?(id: string): Promise<boolean>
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

export function agentInvitationPrompt(launch: AgentLaunch, client: AgentClient, invitation: AgentPairing, permission: AgentPermission): string {
  const profile = client + '-' + invitation.id.replaceAll('-', '').slice(0, 24)
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(launch.command)
  const quote = (value: string): string => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'"
  const args = [launch.script, String(launch.port), profile]
  const command = [launch.command, ...args].map(quote).join(' ')
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  const stdio = { command: launch.command, args, env }
  const setup = {
    claude: 'claude mcp add --scope local --transport stdio perkos --env ELECTRON_RUN_AS_NODE=1 -- ' + command,
    codex: 'codex mcp add --env ELECTRON_RUN_AS_NODE=1 perkos -- ' + command,
    openclaw: 'openclaw mcp set perkos ' + quote(JSON.stringify({ transport: 'stdio', ...stdio, requestTimeoutMs: 620000 })),
    other: 'Add a local stdio MCP server named perkos to this client’s MCP configuration using these values:\n' + JSON.stringify(stdio, null, 2),
  }[client]
  const name = agentClients[client] + ' agent'
  return [
    'Connect this session to PerkOS Runtime on this computer. The person granted “' + agentPermissions[permission] + '”.',
    client === 'other' ? setup : 'Run this command in ' + (windows ? 'PowerShell' : 'your shell') + ' to register the MCP server for this session:\n' + setup,
    'If perkos is already registered, update its existing entry with these settings before reloading. Reload the MCP tools. If a restart is required, ask the person to resume this conversation after restarting the client.',
    'Once the perkos tools are available, call the pair tool with ' + JSON.stringify({ code: invitation.code, name }) + '. The invitation is single-use and expires 15 minutes after creation. Keep the key out of files, logs, and replies. If it is refused, relay the error and ask the person for a fresh invitation.',
    ...(permission === 'work' ? [
      'After pairing, call work_next with {"wait_seconds":30,"include_handoffs":true} and repeat when no assignment arrives. Take only assignments PerkOS gives this session for the selected project.',
      'If work_next returns kind desk-handoff, acknowledge or decline it with work_handoff_respond using the exact returned IDs. The follow-up stays held for the person to start.',
      'Follow the assignment instructions, write only inside its assigned folder, and run the applicable checks there. Call work_hand_in with a short summary when finished and pass assignmentId from work_next as assignment_id when present. If the response is lost, retry the same ID and summary. If you cannot finish, call work_release with a reason. Leave commits, pushes, pull requests, and merges to PerkOS. Call work_next again after handing in or releasing.',
    ] : ['After pairing, call list_projects to confirm that the connection works.']),
  ].join('\n\n')
}
