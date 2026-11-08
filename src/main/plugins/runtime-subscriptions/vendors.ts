/**
 * The subscriptions an agent can run on through the person's own CLI: how to
 * tell whether they are signed in (the vendor's status command), how to sign
 * in (the vendor's login command), how to ask for one answer, and how to read
 * what the CLI prints.
 */
import { field } from '../../core/json'
import type { AccessMode, ToolView } from '../../../shared/contract'
import type { RuntimeChunk } from '../../core/runtime'
import { describeTool, shortOutput } from '../../engine/tools'
import { runCli } from '../../core/cli'

export interface Account {
  signedIn: boolean
  /** One sentence on how the person is signed in, never their email or key. */
  detail: string
  /** What to do instead of signing in, when the installed CLI cannot be used as it is. */
  fix?: string
  models: string[]
  defaultModel: string
}

export interface ChatInput {
  system: string
  prompt: string
  model: string
  cwd: string
}

/** One turn of the vendor's own agent, working in a folder with its tools. */
export interface AgentInput extends ChatInput {
  /** `ask`: edit files and run common development commands in the folder; `full`: anything. */
  access: AccessMode
}

/** What a reader keeps between lines of one answer. */
export interface ReadState {
  streamed: boolean
  /** Tools started in this answer, by the vendor's id, until they end. */
  tools?: Map<string, ToolView>
  /** The folder the agent works in, for shorter paths. */
  folder?: string
}

/**
 * What Claude Code may do without asking in "Ask first": its file tools (edits
 * stay inside the folder), and the commands that build, test and inspect a
 * project. Anything else would need a prompt, and with no one to answer it in
 * a background run, it is refused.
 */
export const CLAUDE_ASK_TOOLS = [
  // Files: only inside the folder (`./**` is the working folder in Claude Code's rules).
  'Read(./**)', 'Edit(./**)', 'Write(./**)', 'MultiEdit(./**)', 'Glob', 'Grep', 'LS', 'TodoWrite',
  'Bash(npm run:*)', 'Bash(npm test:*)', 'Bash(npm install:*)', 'Bash(npm ci:*)', 'Bash(npx tsc:*)', 'Bash(npx vitest:*)', 'Bash(npx eslint:*)',
  'Bash(pnpm:*)', 'Bash(yarn:*)', 'Bash(bun:*)', 'Bash(node:*)', 'Bash(make:*)',
  'Bash(cargo build:*)', 'Bash(cargo test:*)', 'Bash(go build:*)', 'Bash(go test:*)', 'Bash(python -m pytest:*)', 'Bash(pytest:*)',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git branch:*)',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)', 'Bash(pwd)',
]

/** A command as the person wrote it, without the shell Codex wraps it in (`/bin/zsh -lc '…'`). */
export function unwrapShell(command: string): string {
  const match = /^\/bin\/(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command.trim())
  return match?.[2] ?? command
}

/** A tool's input as one line, the way the chat shows tools from the agent engine. */
function toolTitle(name: string, input: unknown, folder: string | undefined): string {
  return describeTool(name.toLowerCase(), JSON.stringify(input ?? {}), folder ?? '/')
}

export interface Vendor {
  id: string
  label: string
  /** Shown under the label, such as "Your Claude subscription". */
  where: string
  binary: string
  install: { detail: string; url?: string }
  /** How to install it: the vendor's own install command per system, and the account to sign in with. */
  setup: { text: string; unix?: string; windows?: string; account: string }
  /** The vendor's own login command. */
  loginArgs: string[]
  /**
   * Where the login's sign-in page may live. The app opens a printed link only on these hosts
   * (or their subdomains), so a CLI's output can never send the person anywhere else.
   */
  loginHosts: string[]
  /**
   * True when the login opens the browser itself. Otherwise (a device-code login, as `grok login`
   * runs with no terminal) the app opens the printed sign-in page.
   */
  loginOpensBrowser: boolean
  /** The vendor's own logout command: it signs the person out of that CLI everywhere on this computer. */
  logoutArgs: string[]
  /** The vendor's own update command, when it has one. */
  updateArgs?: string[]
  account(binary: string): Promise<Account>
  /** Arguments for one answer, and the text sent on stdin so a message is never read as a flag. */
  chat(input: ChatInput): { args: string[]; stdin?: string }
  /** Arguments for one turn of the vendor's own agent in a folder, when it has one. */
  agent?(input: AgentInput): { args: string[]; stdin?: string }
  /** Chunks for one printed line. Throws the vendor's own error text when the answer failed. */
  read(line: unknown, state: ReadState): RuntimeChunk[]
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

/**
 * Lines in the Anthropic Messages stream shape, as Claude Code (`stream-json`)
 * and Grok (`streaming-messages-json`) print them: text deltas, then a result
 * that says whether the turn failed.
 */
function readMessages(label: string): Vendor['read'] {
  return (line, state) => {
    const kind = field(line, 'type')
    const event = kind === 'stream_event' ? field(line, 'event') : line
    if (field(event, 'type') === 'content_block_delta') {
      const delta = field(event, 'delta')
      const piece = field(delta, 'type') === 'text_delta' ? text(field(delta, 'text')) : undefined
      if (piece === undefined) return []
      state.streamed = true
      return [{ type: 'text', delta: piece }]
    }
    if (kind === 'assistant') {
      const content = field(field(line, 'message'), 'content')
      const blocks = Array.isArray(content) ? content : []
      const chunks: RuntimeChunk[] = []
      // Tools the agent calls arrive whole, in its message.
      for (const block of blocks) {
        if (field(block, 'type') !== 'tool_use') continue
        const id = text(field(block, 'id')) ?? `tool-${state.tools?.size ?? 0}`
        const name = text(field(block, 'name')) ?? 'tool'
        const tool: ToolView = { id, name: name.toLowerCase(), title: toolTitle(name, field(block, 'input'), state.folder), state: 'running' }
        state.tools ??= new Map()
        state.tools.set(id, tool)
        chunks.push({ type: 'tool', tool })
      }
      // Without partial messages the whole reply arrives once, in the assistant message.
      if (!state.streamed) {
        const pieces = blocks.map(block => (field(block, 'type') === 'text' ? text(field(block, 'text')) : undefined)).filter((piece): piece is string => piece !== undefined)
        if (pieces.length > 0) state.streamed = true
        chunks.push(...pieces.map(piece => ({ type: 'text' as const, delta: piece })))
      }
      return chunks
    }
    if (kind === 'user') {
      // What each tool returned, with whether it failed.
      const content = field(field(line, 'message'), 'content')
      const chunks: RuntimeChunk[] = []
      for (const block of Array.isArray(content) ? content : []) {
        if (field(block, 'type') !== 'tool_result') continue
        const id = text(field(block, 'tool_use_id')) ?? ''
        const started = state.tools?.get(id)
        if (started === undefined) continue
        const raw = field(block, 'content')
        const output = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map(part => text(field(part, 'text')) ?? '').join('\n') : ''
        state.tools?.delete(id)
        chunks.push({ type: 'tool', tool: { ...started, state: field(block, 'is_error') === true ? 'failed' : 'done', output: shortOutput(output) } })
      }
      return chunks
    }
    if (kind === 'result' && field(line, 'is_error') === true) {
      const errors = field(line, 'errors')
      const first = Array.isArray(errors) ? text(errors[0]) : undefined
      throw new Error(plainError(first ?? text(field(line, 'result')) ?? `${label} could not answer.`))
    }
    return []
  }
}

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1)

/**
 * A vendor error as one sentence: CLIs often wrap the API's answer in JSON after a prefix
 * such as "Internal error:", and the person only needs its `message`.
 * @param raw - the error the CLI printed.
 * @returns the message inside, or the text as it was.
 */
export function plainError(raw: string): string {
  const start = raw.indexOf('{')
  if (start >= 0) {
    try {
      const message = field(JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1)), 'message')
      if (typeof message === 'string' && message !== '') return message.replace(/^API error \(status \d+[^)]*\):\s*/, '')
    } catch {
      // Not JSON after all: the text is shown as it is.
    }
  }
  return raw.trim()
}

/**
 * Whether a vendor error says the CLI's sign-in no longer works: revoked, expired or missing.
 * Its own status check still reads "signed in" then, because that check only looks at the
 * login kept on this computer; the vendor's answer is what tells.
 */
export const signedOut = (message: string): boolean =>
  /authentication_error|authentication_failed|token has been revoked|token (has )?expired|expired token|invalid_grant|refresh_token_reused|not (logged|signed) in|please run \/login|\b401\b|unauthori[sz]ed/i.test(message)

/** Whether a vendor error says the installed CLI must be updated before it can answer. */
export const needsUpdate = (message: string): boolean => /outdated|upgrade required|update to version|too old/i.test(message)

export const CLAUDE_CODE: Vendor = {
  id: 'claude-code',
  label: 'Claude Code',
  where: 'Your Claude subscription',
  binary: 'claude',
  install: { detail: 'Install Claude Code, sign in with your Claude plan, and your agents can think with Claude.', url: 'https://docs.claude.com/en/docs/claude-code/setup' },
  setup: { text: 'Install Claude Code with its official installer.', unix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'irm https://claude.ai/install.ps1 | iex', account: 'your Claude plan' },
  loginArgs: ['auth', 'login', '--claudeai'],
  loginHosts: ['claude.ai', 'claude.com', 'anthropic.com'],
  loginOpensBrowser: true,
  logoutArgs: ['auth', 'logout'],
  updateArgs: ['update'],
  async account(binary) {
    const result = await runCli(binary, ['auth', 'status', '--json'])
    if (result.code !== 0 && /unknown (option|command)/i.test(result.stderr)) {
      return { signedIn: false, detail: '', fix: 'This Claude Code is too old to check its sign-in. Run `claude update`, then press Check again.', models: [], defaultModel: '' }
    }
    let status: unknown
    try {
      status = JSON.parse(result.stdout) as unknown
    } catch {
      // Output that is not the status JSON counts as signed out; the sign-in step says what to do.
      status = undefined
    }
    const signedIn = field(status, 'loggedIn') === true
    const plan = text(field(status, 'subscriptionType'))
    const console = field(status, 'authMethod') === 'console'
    return {
      signedIn,
      detail: !signedIn ? '' : console ? 'Signed in with an Anthropic Console account, billed by use.' : `Signed in with Claude${plan === undefined ? '' : ` ${capitalize(plan)}`}.`,
      models: ['sonnet', 'opus', 'haiku'],
      defaultModel: 'sonnet',
    }
  },
  chat: ({ system, prompt, model }) => ({
    args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      // A chat partner, not a coding agent: no tools, no MCP servers, no saved session.
      '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      `--system-prompt=${system}`,
      ...(model === '' ? [] : ['--model', model]),
    ],
    stdin: prompt,
  }),
  // Claude Code as the coding agent it is, in the folder: its own system prompt with the agent's added.
  agent: ({ system, prompt, model, access }) => ({
    args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--strict-mcp-config', '--no-session-persistence',
      `--append-system-prompt=${system}`,
      ...(model === '' ? [] : ['--model', model]),
      ...(access === 'full'
        ? ['--permission-mode', 'bypassPermissions']
        // dontAsk refuses every tool not allowed beforehand (print mode would otherwise run any command), and the
        // rules go as settings JSON: --allowedTools splits on spaces, which breaks a rule like "Bash(npm test:*)".
        : ['--permission-mode', 'dontAsk', '--settings', JSON.stringify({ permissions: { allow: CLAUDE_ASK_TOOLS } })]),
    ],
    stdin: prompt,
  }),
  read: readMessages('Claude Code'),
}

export const CODEX: Vendor = {
  id: 'codex',
  label: 'Codex',
  where: 'Your ChatGPT subscription',
  binary: 'codex',
  install: { detail: 'Install the Codex CLI, sign in with ChatGPT, and your agents can think with your ChatGPT plan.', url: 'https://developers.openai.com/codex/cli' },
  setup: { text: 'Install the Codex CLI. On a Mac it also comes with the ChatGPT app.', unix: 'npm install -g @openai/codex', windows: 'npm install -g @openai/codex', account: 'your ChatGPT account' },
  loginArgs: ['login'],
  loginHosts: ['openai.com', 'chatgpt.com'],
  loginOpensBrowser: true,
  logoutArgs: ['logout'],
  async account(binary) {
    const result = await runCli(binary, ['login', 'status'])
    const output = `${result.stdout}\n${result.stderr}`
    const signedIn = result.code === 0 && /logged in/i.test(output) && !/not logged in/i.test(output)
    return {
      signedIn,
      detail: !signedIn ? '' : /chatgpt/i.test(output) ? 'Signed in with ChatGPT.' : 'Signed in with an OpenAI API key, billed by use.',
      models: [],
      defaultModel: '',
    }
  },
  chat: ({ system, prompt, model, cwd }) => ({
    args: [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-C', cwd,
      ...(model === '' ? [] : ['-m', model]),
      '-',
    ],
    // Codex has no system prompt flag, so the agent's instructions lead the prompt.
    stdin: `${system}\n\n${prompt}`,
  }),
  // Codex as the coding agent it is: in "Ask first" it writes only inside the folder (with the network, for installs).
  agent: ({ system, prompt, model, cwd, access }) => ({
    args: [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral', '-C', cwd,
      ...(access === 'full'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'approval_policy="never"']),
      ...(model === '' ? [] : ['-m', model]),
      '-',
    ],
    stdin: `${system}\n\n${prompt}`,
  }),
  read(line, state) {
    const kind = field(line, 'type')
    const item = field(line, 'item')
    const itemType = field(item, 'type')
    if ((kind === 'item.started' || kind === 'item.completed') && (itemType === 'command_execution' || itemType === 'file_change' || itemType === 'mcp_tool_call' || itemType === 'web_search')) {
      const id = text(field(item, 'id')) ?? `item-${state.tools?.size ?? 0}`
      const changes = field(item, 'changes')
      const paths = Array.isArray(changes) ? changes.map(change => text(field(change, 'path'))).filter((path): path is string => path !== undefined) : []
      const name = itemType === 'command_execution' ? 'bash' : itemType === 'file_change' ? 'edit' : itemType === 'web_search' ? 'search' : 'tool'
      const title = itemType === 'command_execution'
        ? toolTitle('bash', { command: unwrapShell(text(field(item, 'command')) ?? '') }, state.folder)
        : itemType === 'file_change' ? paths.map(path => toolTitle('edit', { path }, state.folder)).join(', ') || 'Changed files'
        : text(field(item, 'query')) ?? text(field(item, 'tool')) ?? name
      state.tools ??= new Map()
      if (kind === 'item.started') {
        const tool: ToolView = { id, name, title, state: 'running' }
        state.tools.set(id, tool)
        return [{ type: 'tool', tool }]
      }
      state.tools.delete(id)
      const exit = field(item, 'exit_code')
      const failed = field(item, 'status') === 'failed' || (typeof exit === 'number' && exit !== 0)
      const output = text(field(item, 'aggregated_output')) ?? ''
      return [{ type: 'tool', tool: { id, name, title, state: failed ? 'failed' : 'done', ...(output === '' ? {} : { output: shortOutput(output) }) } }]
    }
    if (kind === 'item.completed' && field(item, 'type') === 'agent_message') {
      const piece = text(field(item, 'text'))
      if (piece === undefined) return []
      const delta = state.streamed ? `\n\n${piece}` : piece
      state.streamed = true
      return [{ type: 'text', delta }]
    }
    if (kind === 'turn.failed' || kind === 'error') {
      throw new Error(text(field(field(line, 'error'), 'message')) ?? text(field(line, 'message')) ?? 'Codex could not answer.')
    }
    return []
  },
}

export const GROK: Vendor = {
  id: 'grok',
  label: 'Grok',
  where: 'Your SuperGrok or X Premium subscription',
  binary: 'grok',
  install: { detail: 'Install the Grok CLI from xAI and sign in, and your agents can think with Grok.' },
  setup: { text: 'Install the Grok CLI with xAI\'s official installer.', unix: 'curl -fsSL https://x.ai/cli/install.sh | bash', account: 'your SuperGrok or X Premium account (a code appears here to confirm on x.ai)' },
  // With no terminal, `grok login` prints a device code and a link instead of opening the browser.
  loginArgs: ['login', '--device-auth'],
  loginHosts: ['x.ai'],
  loginOpensBrowser: false,
  logoutArgs: ['logout'],
  updateArgs: ['update'],
  async account(binary) {
    const result = await runCli(binary, ['models'])
    const output = `${result.stdout}\n${result.stderr}`
    const signedIn = result.code === 0 && !/not authenticated|not signed in/i.test(output)
    const models = [...output.matchAll(/^\s*[*-]\s+([\w.:-]+)/gm)].map(match => match[1] ?? '').filter(Boolean)
    const defaultModel = /^\s*\*\s+([\w.:-]+)/m.exec(output)?.[1] ?? /Default model:\s*([\w.:-]+)/.exec(output)?.[1] ?? models[0] ?? ''
    return { signedIn, detail: signedIn ? 'Signed in to Grok.' : '', models, defaultModel }
  },
  chat: ({ system, prompt, model, cwd }) => ({
    // The `=` form keeps a message that starts with a dash from being read as a flag.
    args: [
      `--single=${prompt}`, '--output-format', 'streaming-messages-json',
      '--tools', '', '--max-turns', '1', `--system-prompt-override=${system}`, '--cwd', cwd,
      ...(model === '' ? [] : ['-m', model]),
    ],
  }),
  read: readMessages('Grok'),
}

export const VENDORS: readonly Vendor[] = [CLAUDE_CODE, CODEX, GROK]

/** What a login printed that the person needs: the sign-in page, and the code to confirm there. */
export interface LoginPrompt {
  url?: string
  code?: string
}

/**
 * Read a login's output for the sign-in page and the code to confirm.
 * @param output - what the login printed so far.
 * @param hosts - the hosts the sign-in page may be on.
 * @returns the page when it is https on one of those hosts, and the code when one is shown.
 */
export function readLogin(output: string, hosts: readonly string[]): LoginPrompt {
  // Terminal colours would otherwise split the link and the code.
  const plain = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const url = [...plain.matchAll(/https:\/\/[^\s"'<>]+/g)].map(match => match[0]).find(candidate => {
    try {
      const { hostname } = new URL(candidate)
      return hosts.some(host => hostname === host || hostname.endsWith(`.${host}`))
    } catch {
      return false
    }
  })
  const fromUrl = url === undefined ? undefined : new URL(url).searchParams.get('user_code') ?? undefined
  const code = fromUrl ?? /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/.exec(plain)?.[1]
  return { ...(url === undefined ? {} : { url }), ...(code === undefined ? {} : { code }) }
}
