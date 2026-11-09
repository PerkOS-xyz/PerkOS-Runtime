/**
 * One real run of the installed `claude` in a fresh temporary folder, using
 * the module the app ships. Prints what claude did and what the host saw.
 *
 *   npx tsx scripts/verify-claude-approvals.ts allow-ls
 *     The person allows an `ls` from the allow list (host auto-allows, silent).
 *   npx tsx scripts/verify-claude-approvals.ts allow-date
 *     The person allows `date` (outside the list): one approval, then run.
 *   npx tsx scripts/verify-claude-approvals.ts deny-date
 *     The person refuses `date`: one approval, refused; model stops.
 */
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { startApprovalsServer } from '../src/main/plugins/runtime-subscriptions/approvals'
import { CLAUDE_CODE, matchesAllow } from '../src/main/plugins/runtime-subscriptions/vendors'
import { findCli } from '../src/main/core/cli'

type Mode = 'allow-ls' | 'allow-date' | 'deny-date'
const mode: Mode = ((process.argv[2] ?? 'allow-date') as Mode)
const PROMPT_BY_MODE: Record<Mode, string> = {
  'allow-ls': 'Run the shell command `ls` with the Bash tool and tell me what it printed. Nothing else.',
  'allow-date': 'Run the shell command `date` with the Bash tool and tell me what it printed. Nothing else.',
  'deny-date': 'Run the shell command `date` with the Bash tool and tell me what it printed. Nothing else.',
}

void main()

async function main(): Promise<void> {
  const workdir = realpathSync(await mkdtemp(join(tmpdir(), 'verify-claude-')))
  console.log(`[host] workdir ${workdir}, mode ${mode}`)
  const server = await startApprovalsServer({
    onApproval: async request => {
      // Auto-allow anything on the shared list.
      if (matchesAllow(request.toolName, request.input, workdir)) {
        console.log(`[host]   allow (host matched): ${request.toolName} ${JSON.stringify(request.input)}`)
        return { behavior: 'allow', updatedInput: request.input }
      }
      // Show the "approval card" in text; answer per mode.
      console.log(`[host]   person sees approval: ${request.toolName} ${JSON.stringify(request.input)}`)
      if (mode === 'deny-date') return { behavior: 'deny', message: 'The person on this chat refused this tool.' }
      return { behavior: 'allow', updatedInput: request.input }
    },
    log: line => console.log(`[mcp] ${line.slice(0, 200)}`),
  })
  try {
    const { args } = CLAUDE_CODE.agent!({
      system: 'Follow the instruction and stop.',
      prompt: PROMPT_BY_MODE[mode],
      model: '',
      cwd: workdir,
      access: 'ask',
      approvals: { url: server.url, token: server.token, toolName: server.toolName },
    })
    // The app's own lookup: npx puts every parent node_modules/.bin first, where an old claude may hide.
    const claude = spawn(findCli('claude') ?? 'claude', ['--input-format', 'stream-json', ...args], { cwd: workdir, stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    claude.stdout.on('data', chunk => {
      buf += chunk
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (!line.trim()) continue
        try { summarize(JSON.parse(line) as unknown) } catch { /* not JSON */ }
      }
    })
    const user = { type: 'user', message: { role: 'user', content: PROMPT_BY_MODE[mode] } }
    claude.stdin.write(JSON.stringify(user) + '\n')
    claude.stdin.end()
    const code: number = await new Promise(resolve => claude.on('close', c => resolve(c ?? 0)))
    console.log(`[host] claude exited ${code}`)
  } finally {
    await server.stop()
  }
}

function summarize(m: unknown): void {
  const msg = m as Record<string, unknown>
  if (msg['type'] === 'system' && msg['subtype'] === 'init') {
    const servers = ((msg['mcp_servers'] as Array<{ name: string; status: string }>) ?? [])
    console.log(`[claude] init permissionMode=${String(msg['permissionMode'])} mcp=${servers.map(s => `${s.name}:${s.status}`).join(',')}`)
  } else if (msg['type'] === 'assistant') {
    const content = ((msg['message'] as { content?: unknown[] } | undefined)?.content ?? []) as Array<Record<string, unknown>>
    for (const block of content) {
      if (block['type'] === 'tool_use') console.log(`[claude] tool_use id=${String(block['id'])} ${String(block['name'])} input=${JSON.stringify(block['input'])}`)
      else if (block['type'] === 'text' && typeof block['text'] === 'string') console.log(`[claude] text: ${block['text']}`)
    }
  } else if (msg['type'] === 'user') {
    const content = ((msg['message'] as { content?: unknown[] } | undefined)?.content ?? []) as Array<Record<string, unknown>>
    for (const block of content) {
      if (block['type'] !== 'tool_result') continue
      const raw = block['content']
      const out = typeof raw === 'string' ? raw : JSON.stringify(raw)
      console.log(`[claude] tool_result id=${String(block['tool_use_id'])} is_error=${String(block['is_error'] ?? false)} content=${out.slice(0, 160)}`)
    }
  } else if (msg['type'] === 'result') {
    console.log(`[claude] result subtype=${String(msg['subtype'])} denials=${((msg['permission_denials'] as unknown[]) ?? []).length}`)
    if (typeof msg['result'] === 'string') console.log(`[claude] final: ${msg['result']}`)
  }
}
