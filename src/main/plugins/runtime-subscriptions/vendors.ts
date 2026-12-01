export { runtimeNeedsUpdate as needsUpdate } from '../../../shared/runtime-failure'
/**
 * The subscriptions an agent can run on through the person's own CLI: how to
 * tell whether they are signed in (the vendor's status command), how to sign
 * in (the vendor's login command), how to ask for one answer, and how to read
 * what the CLI prints.
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { field } from '../../core/json'
import type { AccessMode, RuntimeModel, ToolView } from '../../../shared/contract'
import type { RuntimeChunk } from '../../core/runtime'
import { describeTool, shortOutput } from '../../engine/tools'
import { RECONNECT_LINE } from '../../../shared/runtime-exits'
import { runCli } from '../../core/cli'
import { folderContains } from '../../core/git'

export interface Account {
  signedIn: boolean
  /** The CLI reports a sign-in billed through API usage. */
  paidApi?: boolean
  /** One sentence on how the person is signed in, never their email or key. */
  detail: string
  /** What to do instead of signing in, when the installed CLI cannot be used as it is. */
  fix?: string
  models: string[]
  defaultModel: string
  modelCatalog?: RuntimeModel[]
}

export interface ChatInput {
  system: string
  prompt: string
  model: string
  effort?: string
  cwd: string
  /** Both the configured and canonical paths to the app's private data. */
  protectedData?: readonly string[]
}

/** One turn of the vendor's own agent, working in a folder with its tools. */
export interface AgentInput extends ChatInput {
  /** `ask`: edit files and run common development commands in the folder; `full`: anything. */
  access: AccessMode
  /**
   * When set, Claude Code reaches the host over MCP for every tool outside the
   * pre-allowed list, so a person on the chat can allow or refuse it. When
   * absent (a board task), the vendor refuses anything outside the allow list
   * without asking.
   */
  approvals?: { url: string; /** Reaches the CLI through its environment (`PERKOS_APPROVAL_MCP_BEARER`), never its arguments. */ token: string; toolName: string; github?: { url: string } }
  /** Commands the person also allows in Ask first, such as `npm run e2e`. */
  allow?: readonly string[]
}

/** What a reader keeps between lines of one answer. */
export interface ReadState {
  streamed: boolean
  model?: string
  /** Tools started in this answer, by the vendor's id, until they end. */
  tools?: Map<string, ToolView>
  /** Bash results whose ids still need to be checked against the final denial report. */
  bashResults?: Set<string>
  /** A failure to propagate after this line's command reports have been delivered. */
  resultError?: Error
  reconnecting?: string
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
  // Inline CLI settings anchor Edit(/**) to the launch directory. Edit covers writes too.
  'Read(./**)', 'Edit(/**)', 'Glob', 'Grep', 'LS', 'TodoWrite',
  'Bash(npm run typecheck)', 'Bash(npm run build)', 'Bash(npm run check)',
  'Bash(npm test:*)', 'Bash(npm install:*)', 'Bash(npm ci:*)', 'Bash(npx tsc:*)', 'Bash(npx vitest:*)', 'Bash(npx eslint:*)', 'Bash(npx jest:*)',
  'Bash(cargo build:*)', 'Bash(cargo test:*)', 'Bash(cargo check:*)', 'Bash(cargo clippy:*)', 'Bash(go build:*)', 'Bash(go test:*)', 'Bash(go vet:*)', 'Bash(python -m pytest:*)', 'Bash(python3 -m pytest:*)', 'Bash(pytest:*)',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git branch:*)',
  // No cat, head or tail: they read any file on the computer, and the Read tool already reads inside the folder.
  // No find, grep, rg, git grep or git ls-files either: Claude Code already runs read-only search inside the project; "git grep -O<cmd>" runs any command and "git grep -f <file>" reads anywhere.
  'Bash(ls:*)', 'Bash(pwd)',
]

/**
 * Tool names Claude Code must ask the host about. Read and search are safe
 * read-only tools kept on the allow list, so they run free; every write or
 * command reaches the host, which then matches the input against
 * `CLAUDE_ASK_TOOLS` and either auto-allows it or asks the person.
 */
export const CLAUDE_ASK_FROM_HOST = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'] as const

/** Read and search: not sensitive and often the first step; kept on Claude Code's own allow list. */
export const CLAUDE_SAFE_ALLOW = ['Read(./**)', 'Glob', 'Grep', 'LS', 'TodoWrite'] as const

/**
 * Whether Claude Code's pre-allow list covers this tool use, so the host can
 * answer `allow` without asking the person. Patterns are the ones in
 * `CLAUDE_ASK_TOOLS`: a tool name alone (such as `Glob`), or a tool with one
 * argument such as `Bash(npm test:*)` or `Edit(/**)`.
 * @param toolName - the tool Claude Code is asking about.
 * @param input - the tool's input as Claude Code sent it.
 * @param folder - the working folder that anchors file rules.
 * @param allow - the pattern list; `CLAUDE_ASK_TOOLS` by default.
 * @returns whether the host should auto-allow this call.
 */
export function matchesAllow(toolName: string, input: unknown, folder: string, allow: readonly string[] = CLAUDE_ASK_TOOLS): boolean {
  const data = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const gitPath = (path: string) => path.replace(/^[A-Za-z]:/, '').split(/[\\/]/).some(part => /^(?:\.git|git~1)$/i.test(part.split(':')[0]!.replace(/[ .]+$/, '')))
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName) && [data['file_path'], data['notebook_path']].some(path => typeof path === 'string' && (gitPath(path) || gitPath(resolveLinks(resolve(folder, path)))))) return false
  if (toolName === 'Bash' && typeof data.command === 'string') {
    const command = data.command.trim()
    if (/^git\s+(?:log|show|diff|branch)(?:\s|$)/.test(command)) {
      if (/['"\\${}*?\[\]~()]/.test(command)) return false
      const tokens = command.split(/\s+/).slice(2)
      if (tokens.some(token => token.startsWith('=') || token === '--no-index' || token === '--output' || token.startsWith('--output=') || isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token) || (!token.startsWith('-') && !pathInFolder(token, folder)))) return false
    }
    if (/^git\s+branch\b/.test(command)) {
      const args = command.split(/\s+/).slice(2)
      if (args.some(arg => !['--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current', '--no-color', '--color=never'].includes(arg))) return false
    }
  }
  const permissionTool = toolName === 'Write' || toolName === 'MultiEdit' ? 'Edit' : toolName
  for (const pattern of allow) {
    const paren = pattern.indexOf('(')
    const name = paren >= 0 ? pattern.slice(0, paren) : pattern
    if (name !== permissionTool) continue
    if (paren < 0) return true
    const arg = pattern.slice(paren + 1, pattern.lastIndexOf(')'))
    if (arg === '') return true
    // File tools: both relative and absolute paths inside the working folder match.
    if (permissionTool === 'Read' || permissionTool === 'Edit') {
      const path = typeof data['file_path'] === 'string' ? data['file_path'] : ''
      if (pathInFolder(path, folder)) return true
      continue
    }
    // Bash commands: the pattern `cmd:*` or `cmd part:*` matches the command's start, and only a
    // single plain command: `npm test && curl … | sh` must reach the person, not ride on `npm test`.
    if (toolName === 'Bash') {
      const command = typeof data['command'] === 'string' ? data['command'].trim() : ''
      if (!plainCommand(command)) continue
      const prefix = arg.endsWith(':*') ? arg.slice(0, -2) : arg
      if (command === prefix) return true
      if (arg.endsWith(':*') && command.startsWith(prefix + ' ')) return true
      continue
    }
  }
  return false
}

/**
 * @param command - a shell command.
 * @returns whether it is one plain command: no chaining, pipes, background, substitution or redirection.
 */
export function plainCommand(command: string): boolean {
  return command !== '' && !/[;&|`<>\n\r]|\$\(|\$\{/.test(command)
}

/**
 * @param path - a file the agent wants to write, absolute or relative to the folder.
 * @param folder - the folder it works in.
 * @returns whether the file is inside the folder once `..` and the folder's own links are resolved.
 */
export function pathInFolder(path: string, folder: string): boolean {
  if (path === '' || folder === '') return false
  const root = resolveLinks(resolve(folder))
  const full = resolveLinks(resolve(resolve(folder), path))
  const inside = relative(root, full)
  return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))
}

/** A path with `..` gone and the links of its deepest existing folder resolved, so both sides compare alike. */
function resolveLinks(path: string): string {
  let existing = path
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  let real = existing
  try {
    real = realpathSync(existing)
  } catch {
    // Unreadable: compared as written.
  }
  return join(real, relative(existing, path))
}

/**
 * A command as the person wrote it, without the shell Codex wraps it in (`/bin/zsh -lc '…'`).
 * The shell is the person's own, so its folder differs by system: `/usr/bin/bash` on Linux, `/opt/homebrew/bin/zsh` with Homebrew.
 */
export function unwrapShell(command: string): string {
  // Only the folders a system or its package manager installs a shell in: a shell from anywhere else is shown as written.
  const match = /^(?:\/bin|\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command.trim())
  return match?.[2] ?? command
}

/** A tool's input as one line, the way the chat shows tools from the agent engine. */
function toolTitle(name: string, input: unknown, folder: string | undefined): string {
  return describeTool(name.toLowerCase(), JSON.stringify(input ?? {}), folder ?? '/')
}

export interface Vendor {
  readonly accessLevels?: readonly AccessMode[]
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
  /**
   * The variables of the app's environment that are this program's own sign-in, for a person who signs it in that
   * way (a key, or a cloud account) and not with its login. A turn keeps these; every other secret of the app's
   * environment is kept from it. Names as each vendor documents them; not tried here with a real key.
   * @param env - the app's environment, since some names count only with a switch set.
   */
  signInEnv(env: NodeJS.ProcessEnv): string[]
  /** Whether the credentials available to a turn can use the vendor's API. */
  usesPaidApi?(env: NodeJS.ProcessEnv): boolean
  /** Explicit model ids only: unknown models keep the review fallback. */
  contextWindows?: Readonly<Record<string, number>>
  /**
   * The environment variable that moves the vendor's program to another home folder, where it keeps its
   * sign-in and its settings. With it the agents can have a sign-in of their own, apart from the person's.
   */
  home?: string
  /**
   * @param env - variables for the vendor's program, such as its home folder when the agents have their own.
   */
  account(binary: string, env?: NodeJS.ProcessEnv, readModels?: boolean): Promise<Account>
  modelCatalog?(binary: string, env?: NodeJS.ProcessEnv): Promise<RuntimeModel[]>
  /** Arguments for one answer, and the text sent on stdin so a message is never read as a flag. */
  chat(input: ChatInput): { args: string[]; stdin?: string }
  /** Arguments for one turn of the vendor's own agent in a folder, when it has one. */
  agent?(input: AgentInput): { args: string[]; stdin?: string }
  /** Normalize vendor-specific terminal errors, including stderr-only refusals. */
  failure?(message: string): string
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
        if (started.name === 'bash') (state.bashResults ??= new Set()).add(id)
        chunks.push({ type: 'tool', tool: { ...started, state: field(block, 'is_error') === true ? 'failed' : 'done', output: shortOutput(output) } })
      }
      return chunks
    }
    if (kind === 'result') {
      // On the result line, mark every refused tool as failed, so the chat shows
      // a refused step the same way a failed Bash does. Claude Code shapes a
      // deny as a tool_result with is_error=true already, so most denies have
      // been handled above; `permission_denials` catches any that never made it
      // out of the pending map (for example, denies the host answered after an
      // abort).
      const denials = field(line, 'permission_denials')
      const chunks: RuntimeChunk[] = []
      if (Array.isArray(denials)) {
        const seen = new Set<string>()
        const labels: string[] = []
        for (const denied of denials) {
          const id = text(field(denied, 'tool_use_id')) ?? ''
          const name = text(field(denied, 'tool_name')) ?? 'tool'
          const input = field(denied, 'tool_input')
          const inputData = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
          const rawCmd = typeof inputData['command'] === 'string' ? inputData['command'].replace(/\s*\n\s*/g, ' ') : undefined
          const rawLabel = rawCmd !== undefined ? `${name}(${rawCmd})` : name
          const label = rawLabel.length > 80 ? `${rawLabel.slice(0, 77)}...` : rawLabel
          if (!seen.has(label)) { seen.add(label); labels.push(label) }
          state.bashResults?.delete(id)
          if (name.toLowerCase() === 'bash') chunks.push({ type: 'command', outcome: 'denied', ...(input === undefined ? {} : { input }) })
          const started = state.tools?.get(id)
          if (started === undefined) continue
          state.tools?.delete(id)
          chunks.push({ type: 'tool', tool: { ...started, name: name.toLowerCase(), state: 'failed', output: 'Refused by the person.' } })
        }
        // Keep a denial-only result empty. The command reports carry the outcome even without an answer.
        if (labels.length > 0 && state.streamed) {
          let denialText = `\n\nDenied: ${labels.join(', ')}`
          if (denialText.length > 300) denialText = `${denialText.slice(0, 297)}...`
          chunks.push({ type: 'text', delta: denialText })
        }
      }
      if (state.bashResults?.size) chunks.push({ type: 'command', outcome: 'ran' })
      state.bashResults?.clear()
      if (field(line, 'is_error') === true) {
        const errors = field(line, 'errors')
        const first = Array.isArray(errors) ? text(errors[0]) : undefined
        const error = new Error(plainError(first ?? text(field(line, 'result')) ?? `${label} could not answer.`))
        if (!chunks.some(chunk => chunk.type === 'command')) throw error
        state.resultError = error
      }
      return chunks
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
 * @param allow - commands the person also allows, such as `npm run e2e`.
 * @returns the pre-allow list with extra command prefixes, preserving built-in exact rules.
 */
export function allowList(allow: readonly string[] = []): string[] {
  return [...CLAUDE_ASK_TOOLS, ...allow.filter(command => plainCommand(command) && !CLAUDE_ASK_TOOLS.includes(`Bash(${command})`)).map(command => `Bash(${command}:*)`)]
}

/**
 * The permission arguments Claude Code runs with. `full`: bypass. `ask` with
 * approvals: safe read-only tools pre-allowed, every write or command sent
 * through the host's MCP endpoint. `ask` with no approvals (a board task):
 * `dontAsk` refuses any tool outside the pre-allow list, so nothing waits for
 * a person.
 * @param access - how far the agent may reach.
 * @param approvals - the host's MCP endpoint, when a person can answer.
 * @returns the extra CLI arguments.
 */
export function claudePermissionArgs(access: AccessMode, approvals: AgentInput['approvals'], allow: readonly string[] = [], protection: ClaudeDataPermissions = {}): string[] {
  const settingsArgs = (permissions: object) => ['--settings', JSON.stringify({ permissions: { ...permissions, ...protection } })]
  if (access === 'full') return ['--permission-mode', 'bypassPermissions', ...(Object.keys(protection).length ? settingsArgs({}) : [])]
  if (approvals !== undefined) {
    // The host matches every tool on `CLAUDE_ASK_TOOLS` and asks the person
    // for anything else. `ask: CLAUDE_ASK_FROM_HOST` wins over `allow`, so
    // every bash and write call reaches the host; read and search sit on
    // `allow` and run free.
    // Neither endpoint's token is written here: arguments show in the computer's process list. The CLI reads
    // them from its environment, where the host puts them for this one turn.
    const permissions = { allow: [...CLAUDE_SAFE_ALLOW, ...(approvals.github ? ['mcp__perkos_github__github_status', 'mcp__perkos_github__pr_status', 'mcp__perkos_github__pr_threads'] : [])], ask: CLAUDE_ASK_FROM_HOST }
    const mcp = { mcpServers: { ...(approvals.github ? { perkos_github: { type: 'http', url: approvals.github.url, headers: { authorization: 'Bearer ${PERKOS_GITHUB_MCP_BEARER}' } } } : {}), perkos: { type: 'http', url: approvals.url, headers: { authorization: 'Bearer ${PERKOS_APPROVAL_MCP_BEARER}' } } } }
    return [
      '--permission-mode', 'default',
      ...settingsArgs(permissions),
      '--mcp-config', JSON.stringify(mcp),
      '--permission-prompt-tool', approvals.toolName,
    ]
  }
  // dontAsk refuses every tool not allowed beforehand; --allowedTools splits on spaces and breaks "Bash(npm test:*)".
  return ['--permission-mode', 'dontAsk', ...settingsArgs({ allow: allowList(allow) })]
}

type ClaudeDataPermissions = { deny?: string[]; blockReadsOutsideWorkingDirectories?: true; blockWritesOutsideWorkingDirectories?: true }

function claudeDataPermissions(input: Pick<ChatInput, 'protectedData' | 'cwd'>): ClaudeDataPermissions {
  if (!input.protectedData) return {}
  const cwd = canonicalFolder(input.cwd)
  // Claude's absolute deny cannot reopen a descendant. Scope file tools to the retained legacy checkout instead.
  if (input.protectedData.some(path => relative(path, cwd) !== '' && folderContains(path, cwd))) {
    return { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true }
  }
  const deny = input.protectedData.flatMap(path => {
    const absolute = process.platform === 'win32' ? path.replaceAll('\\', '/').replace(/^([A-Z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`) : path
    const pattern = '/' + absolute.replace(/[\\*?\[\]]/g, '\\$&')
    return ['Read', 'Edit'].flatMap(tool => [`${tool}(${pattern})`, `${tool}(${pattern}/**)`])
  })
  return { deny }
}

function canonicalFolder(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    // Silent: The absolute path is the available spelling when the workspace cannot be resolved on disk.
    return resolve(path)
  }
}

/** Whether a switch of the environment is on: set, and not to a word for off. */
const switchedOn = (value: string | undefined): boolean => value !== undefined && !/^(|0|false|no|off)$/i.test(value.trim())

export const CLAUDE_CODE: Vendor = {
  // Claude Code's ordinary window stays 200K, even for models with optional 1M support.
  contextWindows: {
    sonnet: 200_000, opus: 200_000, haiku: 200_000,
    'claude-sonnet-4-5': 200_000, 'claude-sonnet-4-6': 200_000,
    'claude-sonnet-4-20250514': 200_000, 'claude-sonnet-4-5-20250929': 200_000,
    'claude-opus-4-1': 200_000, 'claude-opus-4-5': 200_000, 'claude-opus-4-6': 200_000,
    'claude-opus-4-20250514': 200_000, 'claude-opus-4-1-20250805': 200_000,
    'claude-opus-4-5-20251101': 200_000,
    'claude-haiku-4-5': 200_000, 'claude-haiku-4-5-20251001': 200_000,
    // Only explicit extended-context CLI model ids opt in to 1M.
    'sonnet[1m]': 1_000_000, 'opus[1m]': 1_000_000,
    'claude-sonnet-4-5[1m]': 1_000_000, 'claude-sonnet-4-6[1m]': 1_000_000,
    'claude-opus-4-6[1m]': 1_000_000,
  },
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
  // Its key, its token for a headless sign-in, the key of its client certificate, and the cloud accounts it can
  // bill instead, each only with its switch on. Names as the program has them; not tried here with a real key.
  signInEnv: env => [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
    ...(switchedOn(env['CLAUDE_CODE_USE_BEDROCK']) ? [
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
    ] : []),
    ...(switchedOn(env['CLAUDE_CODE_USE_VERTEX']) ? ['GOOGLE_APPLICATION_CREDENTIALS'] : []),
    ...(switchedOn(env['CLAUDE_CODE_USE_FOUNDRY']) ? ['ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'AZURE_CLIENT_SECRET', 'AZURE_FEDERATED_TOKEN_FILE'] : []),
  ],
  home: 'CLAUDE_CONFIG_DIR',
  usesPaidApi: env => Boolean(env['ANTHROPIC_API_KEY'] || env['ANTHROPIC_AUTH_TOKEN'])
    || ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(name => switchedOn(env[name])),
  async account(binary, env) {
    const result = await runCli(binary, ['auth', 'status', '--json'], undefined, env)
    if (result.code !== 0 && /unknown (option|command)/i.test(result.stderr)) {
      return { signedIn: false, detail: '', fix: 'This Claude Code is too old to check its sign-in. Run `claude update`, then press Check again.', models: [], defaultModel: '' }
    }
    if (result.code === null) throw new Error('Claude Code sign-in check failed.')
    const status: unknown = JSON.parse(result.stdout)
    if (typeof field(status, 'loggedIn') !== 'boolean') throw new Error('Invalid Claude Code sign-in status.')
    const signedIn = field(status, 'loggedIn') === true
    const plan = text(field(status, 'subscriptionType'))
    const console = field(status, 'authMethod') === 'console'
    const provider = field(status, 'apiProvider')
    const paidApi = console || field(status, 'authMethod') === 'api_key' || provider === 'bedrock' || provider === 'vertex' || provider === 'foundry'
    return {
      signedIn,
      ...(signedIn && paidApi ? { paidApi: true } : {}),
      detail: !signedIn ? '' : console ? 'Signed in with an Anthropic Console account, billed by use.' : `Signed in with Claude${plan === undefined ? '' : ` ${capitalize(plan)}`}.`,
      models: ['sonnet', 'opus', 'haiku'],
      defaultModel: 'sonnet',
    }
  },
  chat: ({ system, prompt, model, effort }) => ({
    args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      // A chat partner, not a coding agent: no tools, no MCP servers, no saved session.
      '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      `--system-prompt=${system}`,
      ...(model === '' ? [] : ['--model', model]),
      ...(effort ? ['--effort', effort] : []),
    ],
    stdin: prompt,
  }),
  // Claude Code as the coding agent it is, in the folder: its own system prompt with the agent's added.
  agent: ({ system, prompt, model, access, approvals, allow, effort, protectedData, cwd }) => ({
    args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--strict-mcp-config', '--no-session-persistence',
      // Load only Runtime's explicit --settings, never user, project or local rules.
      '--setting-sources', '',
      `--append-system-prompt=${system}`,
      ...(model === '' ? [] : ['--model', model]),
      ...(effort ? ['--effort', effort] : []),
      ...claudePermissionArgs(access, approvals, allow, claudeDataPermissions({ protectedData, cwd })),
    ],
    stdin: prompt,
  }),
  read: withIdentity(readMessages('Claude Code')),
}

// Disables plug-in features Codex loads from outside config.toml even when
// --ignore-user-config is set: apps, plugins, browser-use, computer-use, hooks,
// and remote plugin install. Use -c (not --disable) so an unknown name is
// silently ignored rather than aborting on a CLI update that drops a flag.
// memories is off by default. Skills in ~/.codex/skills (text, read-only) and
// Codex's built-in skills (imagegen, openai-docs, skill-creator, skill-installer)
// cannot be turned off without copying CODEX_HOME, which would break auth.
const CODEX_FEATURE_FLAGS: string[] = [
  '-c', 'features.apps=false',
  '-c', 'features.plugins=false',
  '-c', 'features.browser_use=false',
  '-c', 'features.browser_use_external=false',
  '-c', 'features.in_app_browser=false',
  '-c', 'features.computer_use=false',
  '-c', 'features.hooks=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.skill_mcp_dependency_install=false',
]

function codexDataArgs(cwd: string, protectedData: readonly string[], access: 'read-only' | 'ask' | 'full'): string[] {
  const workspace = canonicalFolder(cwd)
  const filesystem = Object.fromEntries(protectedData.map(path => [path, 'deny']))
  if (access === 'full') filesystem[':root'] = 'write'
  // The host always sets TMPDIR to a per-turn folder in cwd for Ask first. Retain that grant only.
  if (access === 'ask') filesystem[':slash_tmp'] = 'read'
  // A legacy checkout may stay in the data folder while it has unsaved work. Reopen only its subtree.
  if (protectedData.some(path => relative(path, workspace) !== '' && folderContains(path, workspace))) {
    filesystem[workspace] = access === 'read-only' ? 'read' : 'write'
  }
  // A scoped dot rule makes Codex treat directory names containing glob characters as literal paths.
  const rules = Object.entries(filesystem).map(([path, mode]) => {
    const value = JSON.stringify(mode)
    return `${JSON.stringify(path)} = ${path.startsWith(':') ? value : `{ "." = ${value} }`}`
  })
  return [
    '-c', 'default_permissions="perkos-data"',
    ...(access === 'full' ? [] : ['-c', `permissions.perkos-data.extends="${access === 'ask' ? ':workspace' : ':read-only'}"`]),
    '-c', `permissions.perkos-data.filesystem={ ${rules.join(', ')} }`,
    '-c', `permissions.perkos-data.network.enabled=${access !== 'read-only'}`,
    '-c', 'approval_policy="never"',
  ]
}

async function codexModelCatalog(binary: string, env?: NodeJS.ProcessEnv): Promise<RuntimeModel[]> {
  try {
    const result = await runCli(binary, ['debug', 'models'], 10_000, env)
    if (result.code !== 0) return []
    const models = field(JSON.parse(result.stdout), 'models')
    if (!Array.isArray(models)) return []
    const listed: Array<RuntimeModel & { priority: number }> = []
    for (const model of models) {
      const visibility = field(model, 'visibility')
      if (visibility === 'hide') continue
      const slug = text(field(model, 'slug'))
      const displayName = text(field(model, 'display_name'))
      const contextWindow = field(model, 'context_window')
      const priority = field(model, 'priority')
      if (visibility !== 'list' || slug === undefined || displayName === undefined
        || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0
        || typeof priority !== 'number' || !Number.isSafeInteger(priority)) return []
      const supported = field(model, 'supported_reasoning_levels')
      const effortLevels = Array.isArray(supported) ? supported.map(each => typeof each === 'string' ? each : field(each, 'effort')).filter((each): each is string => typeof each === 'string') : []
      listed.push({ slug, displayName, contextWindow, priority, ...(effortLevels.length ? { effortLevels } : {}) })
    }
    return listed.sort((a, b) => a.priority - b.priority).map(({ priority: _, ...model }) => model)
  } catch {
    return []
  }
}

export const CODEX: Vendor = {
  // CLI model catalog windows (rather than larger optional API windows).
  contextWindows: {
    'gpt-5': 272_000, 'gpt-5-codex': 272_000,
    'gpt-5.1': 272_000, 'gpt-5.1-codex': 272_000, 'gpt-5.1-codex-max': 272_000,
    'gpt-5.1-codex-mini': 272_000, 'gpt-5.2': 272_000, 'gpt-5.2-codex': 272_000,
    'gpt-5.3-codex': 272_000, 'gpt-5.4': 272_000,
    'gpt-5.6-sol': 272_000, 'gpt-5.6-terra': 272_000, 'gpt-5.6-luna': 272_000,
    'gpt-6-sol': 272_000, 'gpt-6-astra': 272_000, 'gpt-6-luna': 272_000,
    'gpt-6.1-sol': 500_000, 'gpt-6.1-terra': 500_000,
    'gpt-6.2-sol': 500_000, 'gpt-6.2-astra': 272_000,
  },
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
  // A Codex set up with another provider names its key's variable in its own settings: that one is not known here.
  signInEnv: () => ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
  usesPaidApi: env => Boolean(env['OPENAI_API_KEY'] || env['CODEX_API_KEY']),
  home: 'CODEX_HOME',
  modelCatalog: codexModelCatalog,
  async account(binary, env, readModels = true) {
    const result = await runCli(binary, ['login', 'status'], undefined, env)
    const output = `${result.stdout}\n${result.stderr}`
    if (result.code === null || (result.code !== 0 && !/not logged in|not authenticated|not signed in/i.test(output))) throw new Error('Sign-in check failed.')
    const signedIn = result.code === 0 && /logged in/i.test(output) && !/not logged in/i.test(output)
    const chatgpt = /chatgpt/i.test(output)
    const modelCatalog = readModels ? await codexModelCatalog(binary, env) : []
    return {
      signedIn,
      ...(signedIn && !chatgpt ? { paidApi: true } : {}),
      detail: !signedIn ? '' : chatgpt ? 'Signed in with ChatGPT.' : 'Signed in with an OpenAI API key, billed by use.',
      models: modelCatalog.map(model => model.slug),
      defaultModel: modelCatalog[0]?.slug ?? '',
      ...(modelCatalog.length === 0 ? {} : { modelCatalog }),
    }
  },
  chat: ({ system, prompt, model, cwd, effort, protectedData }) => ({
    args: [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral',
      '--ignore-user-config', '--ignore-rules',
      ...CODEX_FEATURE_FLAGS,
      ...(protectedData ? codexDataArgs(cwd, protectedData, 'read-only') : ['--sandbox', 'read-only']), '-C', cwd,
      ...(model === '' ? [] : ['-m', model]),
      ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      '-',
    ],
    // Codex has no system prompt flag, so the agent's instructions lead the prompt.
    stdin: `${system}\n\n${prompt}`,
  }),
  // Non-Full runs use workspace-write with network access and no escalation.
  // Exclude the default system temp grants; the host supplies a per-turn temp folder inside cwd.
  // This governs agent tools; the CLI still keeps its own state in CODEX_HOME.
  agent: ({ system, prompt, model, cwd, access, effort, protectedData }) => ({
    args: [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral',
      '--ignore-user-config', '--ignore-rules',
      ...CODEX_FEATURE_FLAGS,
      '-C', cwd,
      ...(protectedData ? codexDataArgs(cwd, protectedData, access) : access === 'full'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
          '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
          '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '-c', 'approval_policy="never"']),
      ...(model === '' ? [] : ['-m', model]),
      ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      '-',
    ],
    stdin: `${system}\n\n${prompt}`,
  }),
  read(line, state) {
    const kind = field(line, 'type')
    state.reconnecting = undefined
    const reconnecting = typeof line === 'string' ? line : kind === 'error' ? text(field(line, 'message')) : undefined
    // Codex emits reconnect attempts as errors even when the live turn goes on.
    if (reconnecting !== undefined && RECONNECT_LINE.test(reconnecting)) {
      state.reconnecting = reconnecting
      return []
    }
    const item = field(line, 'item')
    const itemType = field(item, 'type')
    if ((kind === 'item.started' || kind === 'item.completed') && (itemType === 'command_execution' || itemType === 'file_change' || itemType === 'mcp_tool_call' || itemType === 'web_search')) {
      const id = text(field(item, 'id')) ?? `item-${state.tools?.size ?? 0}`
      const changes = field(item, 'changes')
      const paths = Array.isArray(changes) ? changes.map(change => text(field(change, 'path'))).filter((path): path is string => path !== undefined) : []
      const server = text(field(item, 'server'))
      const name = itemType === 'command_execution' ? 'bash' : itemType === 'file_change' ? 'edit' : itemType === 'web_search' ? 'search'
        : server ? `mcp__${server}__${text(field(item, 'tool')) ?? ''}` : 'tool'
      const command = itemType === 'command_execution' ? unwrapShell(text(field(item, 'command')) ?? '').trim() : undefined
      const title = itemType === 'command_execution'
        ? toolTitle('bash', { command }, state.folder)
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
      const chunks: RuntimeChunk[] = [{ type: 'tool', tool: { id, name, title, ...(command ? { command } : {}), state: failed ? 'failed' : 'done', ...(output === '' ? {} : { output: shortOutput(output) }) } }]
      if (itemType === 'command_execution' && typeof exit === 'number') chunks.push({ type: 'command', outcome: 'ran' })
      return chunks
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

/** Grok ends headless execution on refusal and reports it only on stderr. */
export function grokFailure(message: string): string {
  const denied = /permission required: Execute `([^`]+)` was not run, as a headless run cannot ask for approval/.exec(message)
  return denied === null ? message : `Denied: ${denied[1]}`
}

export const GROK: Vendor = {
  // https://docs.x.ai/developers/models (2026-11-11).
  contextWindows: {
    'grok-4.7': 500_000, 'grok-4.6': 200_000, 'grok-4.3': 200_000,
    'grok-4': 256_000, 'grok-4-0709': 256_000, 'grok-code-fast-1': 256_000,
    'grok-3': 131_072, 'grok-3-mini': 131_072,
    'grok-4-fast-reasoning': 2_000_000, 'grok-4-fast-non-reasoning': 2_000_000,
    'grok-4-1-fast-reasoning': 2_000_000, 'grok-4-1-fast-non-reasoning': 2_000_000,
  },
  id: 'grok',
  accessLevels: ['full'],
  label: 'Grok',
  where: 'Your SuperGrok or X Premium subscription',
  binary: 'grok',
  install: { detail: 'Install the Grok CLI from xAI and sign in, and your agents can think with Grok.' },
  setup: { text: 'Install the Grok CLI with xAI\'s official installer.', unix: 'curl -fsSL https://x.ai/cli/install.sh | bash', account: 'your SuperGrok or X Premium account (a code appears here to confirm on x.ai)' },
  // With no terminal, `grok login` prints a device code and a link instead of opening the browser.
  signInEnv: () => ['XAI_API_KEY'],
  usesPaidApi: env => Boolean(env['XAI_API_KEY']),
  loginArgs: ['login', '--device-auth'],
  loginHosts: ['x.ai'],
  loginOpensBrowser: false,
  logoutArgs: ['logout'],
  updateArgs: ['update'],
  // Named in the program itself; not in its help. Tried with the real program on 2026-11-14: with an empty
  // folder here it says it is not signed in, while the person's own stays signed in. Signing in inside that folder
  // was not tried.
  home: 'GROK_HOME',
  async account(binary, env) {
    const result = await runCli(binary, ['models'], undefined, env)
    const output = `${result.stdout}\n${result.stderr}`
    if (result.code === null || (result.code !== 0 && !/not logged in|not authenticated|not signed in/i.test(output))) throw new Error('Sign-in check failed.')
    const signedIn = result.code === 0 && !/not authenticated|not signed in/i.test(output)
    const models = [...output.matchAll(/^\s*[*-]\s+([\w.:-]+)/gm)].map(match => match[1] ?? '').filter(Boolean)
    const defaultModel = /^\s*\*\s+([\w.:-]+)/m.exec(output)?.[1] ?? /Default model:\s*([\w.:-]+)/.exec(output)?.[1] ?? models[0] ?? ''
    return { signedIn, detail: signedIn ? 'Signed in to Grok.' : '', models, defaultModel }
  },
  chat: ({ system, prompt, model, cwd }) => ({
    // The `=` form keeps a message that starts with a dash from being read as a flag.
    args: [
      `--single=${prompt}`, '--output-format', 'streaming-messages-json', '--include-partial-messages',
      '--tools', '', '--max-turns', '1', `--system-prompt-override=${system}`, '--cwd', cwd,
      ...(model === '' ? [] : ['-m', model]),
    ],
  }),
  // Keep Grok's coding system prompt and tool loop; only chat disables tools.
  agent: ({ system, prompt, model, cwd, access }) => {
    // CLI 1.0.77 merges personal Claude permission grants even with Claude
    // compatibility disabled. dontAsk cannot enforce the board's allow list.
    if (access !== 'full') throw new Error('Grok Ask first is unavailable: Grok CLI loads personal Claude permission rules and cannot isolate the task allow list. Use Full access only for trusted tasks.')
    return {
      args: [
        `--single=${prompt}`, '--cwd', cwd,
        '--output-format', 'streaming-messages-json', '--include-partial-messages',
        `--rules=${system}`,
        ...(model === '' ? [] : ['-m', model]),
        '--permission-mode', 'bypassPermissions',
      ],
    }
  },
  failure: grokFailure,
  read: withIdentity(readMessages('Grok')),
}

const DSH_KEY = 'DEEPSEEK_API_KEY'

function dshTurn({ system, prompt }: ChatInput, permissions: readonly string[] = []) {
  // The subscription launcher passes neither a session ID nor a Git directory.
  return { args: ['--profile', 'headless', '--json', ...permissions, '-'], stdin: `${system}\n\n${prompt}` }
}

export const DSH: Vendor = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  where: 'Your DeepSeek API key',
  binary: 'dsh',
  accessLevels: ['ask'],
  install: { detail: 'Install DeepSeek Harness with Node.js 24.9 or newer and set DEEPSEEK_API_KEY in the app’s environment.' },
  setup: {
    text: 'Install DeepSeek Harness with Node.js 24.9 or newer.',
    unix: 'npm install -g @deepseek-ai/dsh',
    windows: 'npm install -g @deepseek-ai/dsh',
    account: 'DEEPSEEK_API_KEY set in the app’s environment',
  },
  loginArgs: [],
  loginHosts: [],
  loginOpensBrowser: false,
  logoutArgs: [],
  signInEnv: () => [DSH_KEY],
  usesPaidApi: () => true,
  async account(binary, env) {
    const result = await runCli(binary, ['--version'], undefined, { [DSH_KEY]: undefined })
    if (result.code !== 0) throw new Error('DeepSeek Harness version check failed.')
    const signedIn = Boolean(env?.[DSH_KEY] ?? process.env[DSH_KEY])
    return {
      signedIn,
      detail: signedIn ? 'Signed in with a DeepSeek API key, billed by use. The headless profile chooses the model.' : '',
      ...(!signedIn ? { fix: 'Set DEEPSEEK_API_KEY in the app’s environment, then press Check again.' } : {}),
      models: [],
      defaultModel: '',
    }
  },
  chat: input => dshTurn(input),
  agent: input => dshTurn(input, ['--permission-mode', 'workspace-write', '--approval-policy', 'never']),
  read: withIdentity(line => {
    const kind = field(line, 'type')
    // RuntimeChunk has no session ID field.
    if (kind === 'error') throw new Error(text(field(line, 'message')) ?? 'DeepSeek Harness could not answer.')
    if (kind !== 'final') return []
    const reason = field(line, 'reason')
    if ((text(reason) ?? field(reason, 'kind')) !== 'completed') {
      throw new Error(text(field(reason, 'message')) ?? 'DeepSeek Harness did not complete the turn.')
    }
    const answer = text(field(line, 'text'))
    return answer === undefined ? [] : [{ type: 'text', delta: answer }]
  }),
}

const GEMINI_KEY = 'GEMINI_API_KEY'
const GEMINI_HOME = 'GEMINI_CLI_HOME'

function geminiTurn({ system, prompt, model }: ChatInput, mode: 'plan' | 'yolo') {
  // The launcher sets cwd and provides the conversation. Each call starts a fresh session.
  return {
    args: [
      `--prompt=${system}\n\n${prompt}`, '--output-format', 'stream-json', '--approval-mode', mode,
      ...(model === '' ? [] : [`--model=${model}`]),
    ],
  }
}

export const GEMINI_CLI: Vendor = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  where: 'Your Google account or Gemini API key',
  binary: 'gemini',
  accessLevels: ['full'],
  install: { detail: 'Install Gemini CLI and sign in with Google or set GEMINI_API_KEY.', url: 'https://geminicli.com/docs/get-started/installation/' },
  setup: {
    text: 'Install Gemini CLI with npm, then run gemini in a terminal to sign in.',
    unix: 'npm install -g @google/gemini-cli',
    windows: 'npm install -g @google/gemini-cli',
    account: 'your Google account, or GEMINI_API_KEY set in the app’s environment',
  },
  loginArgs: [],
  loginHosts: ['accounts.google.com'],
  loginOpensBrowser: true,
  logoutArgs: [],
  home: GEMINI_HOME,
  signInEnv: () => [GEMINI_KEY],
  usesPaidApi: env => Boolean(env[GEMINI_KEY]),
  async account(binary, env) {
    const separateHome = env?.[GEMINI_HOME]
    const home = separateHome || process.env[GEMINI_HOME] || homedir()
    const result = await runCli(binary, ['--version'], undefined, { [GEMINI_HOME]: home, [GEMINI_KEY]: undefined })
    if (result.code !== 0) throw new Error('Gemini CLI version check failed.')
    // Check only for the credential file's existence. The CLI owns its contents.
    const google = existsSync(join(home, '.gemini', 'oauth_creds.json'))
    const key = Object.hasOwn(env ?? {}, GEMINI_KEY) || (!separateHome && Object.hasOwn(process.env, GEMINI_KEY))
    return {
      signedIn: google || key,
      detail: google ? 'Signed in with Google.' : key ? 'Signed in with a Gemini API key.' : '',
      models: ['auto'],
      defaultModel: 'auto',
    }
  },
  chat: input => geminiTurn(input, 'plan'),
  agent: input => {
    if (input.access !== 'full') throw new Error('Gemini CLI agent turns require Full access.')
    return geminiTurn(input, 'yolo')
  },
  read: withIdentity((line, state) => {
    const kind = field(line, 'type')
    if (kind === 'message' && field(line, 'role') === 'assistant') {
      const delta = text(field(line, 'content'))
      return delta === undefined ? [] : [{ type: 'text', delta }]
    }
    if (kind === 'error' && field(line, 'severity') !== 'warning') {
      throw new Error(text(field(line, 'message')) ?? 'Gemini CLI could not answer.')
    }
    if (kind === 'result' && field(line, 'status') === 'error') {
      throw new Error(text(field(field(line, 'error'), 'message')) ?? 'Gemini CLI did not complete the turn.')
    }
    const id = text(field(line, 'tool_id'))
    const name = text(field(line, 'tool_name'))
    if (kind === 'tool_use' && id !== undefined && name !== undefined) {
      const tool: ToolView = { id, name, title: toolTitle(name, field(line, 'parameters'), state.folder), state: 'running' }
      ;(state.tools ??= new Map()).set(id, tool)
      return [{ type: 'tool', tool }]
    }
    if (kind === 'tool_result' && id !== undefined) {
      const tool = state.tools?.get(id)
      if (tool === undefined) return []
      state.tools?.delete(id)
      const output = text(field(line, 'output')) ?? text(field(field(line, 'error'), 'message'))
      return [{ type: 'tool', tool: { ...tool, state: field(line, 'status') === 'error' ? 'failed' : 'done', ...(output === undefined ? {} : { output: shortOutput(output) }) } }]
    }
    return []
  }),
}

CODEX.read = withIdentity(CODEX.read)

/** Runtime output is authoritative; configured aliases are never evidence. */
export function reportedModel(line: unknown): string | undefined {
  const payload = field(line, 'payload')
  const config = field(line, 'config') ?? field(line, 'session') ?? payload
  const usage = field(line, 'modelUsage')
  const models = typeof usage === 'object' && usage !== null ? Object.keys(usage) : []
  return text(field(line, 'model')) ?? text(field(config, 'model'))
    ?? text(field(field(line, 'message'), 'model')) ?? (models.length === 1 ? models[0] : undefined)
}

function withIdentity(read: Vendor['read']): Vendor['read'] {
  return (line, state) => {
    const model = reportedModel(line)
    const identity: RuntimeChunk[] = model !== undefined && model !== state.model
      ? [{ type: 'identity', identity: { model, modelSource: 'reported' } }] : []
    if (model !== undefined) state.model = model
    const kind = field(line, 'type')
    const usage = kind === 'result' || kind === 'turn.completed' ? field(line, 'usage') : undefined
    const prompt = field(usage, 'input_tokens')
    const output = field(usage, 'output_tokens')
    const cached = field(usage, kind === 'result' ? 'cache_read_input_tokens' : 'cached_input_tokens')
    const created = field(usage, 'cache_creation_input_tokens')
    const turns = kind === 'turn.completed' ? 1 : field(line, 'num_turns')
    const counts: RuntimeChunk[] = typeof prompt === 'number' && typeof output === 'number' ? [{
      type: 'usage', prompt: kind === 'result' ? prompt + (typeof cached === 'number' ? cached : 0) + (typeof created === 'number' ? created : 0) : prompt, output,
      ...(typeof cached === 'number' ? { cached } : {}), ...(typeof turns === 'number' ? { turns } : {}),
    }] : []
    return [...identity, ...read(line, state), ...counts]
  }
}

export const VENDORS: readonly Vendor[] = [CLAUDE_CODE, CODEX, GROK, DSH, GEMINI_CLI]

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

/** Configure only this turn’s MCP endpoints, preserving existing approval and sandbox flags. */
export function addSeatMcpArgs(runtime: string, args: string[], servers: Record<string, string>, tokenEnv: string): void {
  const entries = Object.entries(servers)
  if (!entries.length) return
  if (runtime === 'codex') {
    for (const [name, url] of entries) {
      args.splice(-1, 0, '-c', `mcp_servers."${name}".url=${JSON.stringify(url)}`,
        '-c', `mcp_servers."${name}".bearer_token_env_var=${JSON.stringify(tokenEnv)}`)
    }
  }
  if (runtime === 'claude-code') {
    const mcp = args.indexOf('--mcp-config')
    const existing = mcp === -1 ? {} : JSON.parse(args[mcp + 1]!).mcpServers
    const configured = Object.fromEntries(entries.map(([name, url]) =>
      [name, { type: 'http', url, headers: { Authorization: 'Bearer ${' + tokenEnv + '}' } }]))
    const config = JSON.stringify({ mcpServers: { ...existing, ...configured } })
    if (mcp === -1) args.push('--mcp-config', config)
    else args[mcp + 1] = config
    const allowed = entries.map(([name]) => `mcp__${name}__*`)
    const permissions = args.indexOf('--allowedTools')
    if (permissions === -1) args.push('--allowedTools', ...allowed)
    else args.splice(permissions + 1, 0, ...allowed)
  }
}

/** Folder reviews use the vendor's read-only tools. */
export function reviewArgs(vendor: Vendor, input: ChatInput, folderReview = false): { args: string[]; stdin?: string } {
  if (vendor.id === 'codex') {
    const request = vendor.chat(input)
    if (!input.protectedData) request.args.splice(1, 0, '-c', 'approval_policy="never"')
    return request
  }
  if (vendor.id === 'claude-code' && !folderReview) return vendor.chat(input)
  if (vendor.id === 'claude-code') {
    const request = vendor.chat(input)
    request.args[request.args.indexOf('--tools') + 1] = 'Read'
    request.args.push('--allowedTools', 'Read(/**)', '--permission-mode', 'dontAsk', '--setting-sources', '',
      '--settings', JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true, ...claudeDataPermissions(input) } }))
    return request
  }
  if (vendor.id !== 'grok') throw new Error(`${vendor.label} cannot guarantee a review without commands or writes.`)
  return vendor.chat(input)
}
export { supportsReview } from '../../../shared/review'
