import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { createInterface } from 'node:readline'
import { Coordinator } from './client'
import type { CoordinatorBuild } from './overview'
import { callTool, tools } from './tools'

const instructions = [
  'Call overview first. PerkOS Runtime organizes tasks on project boards. Builders and reviewers are agents that run on this computer or linked computers. Sparky watches the boards, helps recover stuck work, and asks the person when a decision is needed. Call support_help for the reporting guide and use support_report and support_my_reports to send and track Runtime feedback.',
  'A task starts in Backlog. When it starts, it moves to In progress and a builder does the work. In Review, a reviewer or the person checks the result. Work can be sent back for changes. Once approved, the app handles the pull request and merge according to the project settings. The task moves to Done when it is finished.',
  'Use the coordinator tools to read boards and results, create or update tasks, start or stop work, and send notes or return work for changes. Create or edit agents only if the person has enabled it for this device. Choose a linked computer as the router of a project only if the person has enabled May link computers and choose the router. Link two computers you own, both already linked to this one, only with that same switch: the new link has the fixed access of one of your computers and does not change other permissions. Never approve work, merge it, or change access or permissions. Tell the person what they can do when a decision is theirs. Use workload for charts. An agent connected with May work on tasks can also be a builder on the board. Use work_next to take a task, work_hand_in to finish it, and work_release if you cannot finish it. A project-scoped Task worker can use work_next with include_handoffs to check for a Desk handoff. For kind desk-handoff use work_handoff_respond with its exact IDs. Its follow-up stays held.',
].join('\n\n')

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

function previousToolList(file: string | undefined): string | undefined {
  if (file === undefined) return undefined
  try {
    const saved = readFileSync(file, 'utf8')
    if (/^[0-9a-f]{64}$/.test(saved)) return saved
  } catch {
    // A first connection may have no previous tool list.
  }
}

function saveToolList(file: string, signature: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, signature, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  } catch {
    // Tool discovery remains available if the profile cannot be written.
    try { rmSync(temporary, { force: true }) } catch { /* Best effort. */ }
  }
}

export function startMcp(client: Coordinator, input: Readable, output: Writable,
  { build, toolListFile }: { build?: CoordinatorBuild; toolListFile?: string } = {},
): ReturnType<typeof createInterface> {
  const signature = createHash('sha256').update(JSON.stringify(tools.toSorted((a, b) => a.name.localeCompare(b.name, 'en')))).digest('hex')
  const previous = previousToolList(toolListFile)
  const listChanged = previous !== undefined && previous !== signature
  let initializing = false
  let initialized = false
  const lines = createInterface({ input })
  lines.on('line', line => { void handle(line) })
  lines.on('close', () => { client.close() })
  async function handle(line: string): Promise<void> {
    let msg: { id?: number | string; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> } }
    try { msg = JSON.parse(line) } catch { reply(null, undefined, { code: -32700, message: 'Send one JSON-RPC message per line.' }); return }
    if (!msg || typeof msg !== 'object') { reply(null, undefined, { code: -32600, message: 'Send a JSON-RPC request.' }); return }
    if (msg.id === undefined) {
      if (msg.method === 'notifications/initialized' && initializing && !initialized) {
        initialized = true
        if (listChanged) output.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n')
        if (toolListFile !== undefined && previous !== signature) saveToolList(toolListFile, signature)
      }
      return
    }
    if (msg.method === 'initialize') {
      initializing = true
      const requested = msg.params?.protocolVersion
      const protocolVersion = requested !== undefined && versions.includes(requested) ? requested : versions[0]
      reply(msg.id, { protocolVersion, capabilities: { tools: listChanged ? { listChanged: true } : {} }, serverInfo: { name: 'perkos-coordinator', version: build?.version ?? '1' }, instructions })
    } else if (msg.method === 'ping') reply(msg.id, {})
    else if (msg.method === 'tools/list') reply(msg.id, { tools })
    else if (msg.method === 'tools/call') {
      try {
        const name = msg.params?.name ?? ''
        const value = await callTool(client, name, msg.params?.arguments ?? {}, build)
        const content = name === 'task_capture' && typeof value === 'string'
          ? { type: 'image', mimeType: 'image/png', data: value }
          : { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }
        reply(msg.id, { content: [content] })
      } catch (error) {
        reply(msg.id, { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Could not complete the call. Read the board, then try again.' }] })
      }
    } else reply(msg.id, undefined, { code: -32601, message: 'Use initialize, tools/list or tools/call.' })
  }
  function reply(id: unknown, result?: unknown, error?: unknown): void {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n')
  }

  return lines
}
