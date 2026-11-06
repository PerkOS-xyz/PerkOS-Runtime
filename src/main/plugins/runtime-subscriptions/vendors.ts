/**
 * The subscriptions an agent can run on through the person's own CLI: how to
 * tell whether they are signed in (the vendor's status command), how to sign
 * in (the vendor's login command), how to ask for one answer, and how to read
 * what the CLI prints.
 */
import { field } from '../../core/json'
import type { RuntimeChunk } from '../../core/runtime'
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

/** What a reader keeps between lines of one answer. */
export interface ReadState {
  streamed: boolean
}

export interface Vendor {
  id: string
  label: string
  /** Shown under the label, such as "Your Claude subscription". */
  where: string
  binary: string
  install: { detail: string; url?: string }
  loginArgs: string[]
  account(binary: string): Promise<Account>
  /** Arguments for one answer, and the text sent on stdin so a message is never read as a flag. */
  chat(input: ChatInput): { args: string[]; stdin?: string }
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
    if (kind === 'assistant' && !state.streamed) {
      // Without partial messages the whole reply arrives once, in the assistant message.
      const content = field(field(line, 'message'), 'content')
      const pieces = Array.isArray(content) ? content.map(block => (field(block, 'type') === 'text' ? text(field(block, 'text')) : undefined)).filter((piece): piece is string => piece !== undefined) : []
      if (pieces.length > 0) state.streamed = true
      return pieces.map(piece => ({ type: 'text', delta: piece }))
    }
    if (kind === 'result' && field(line, 'is_error') === true) {
      const errors = field(line, 'errors')
      const first = Array.isArray(errors) ? text(errors[0]) : undefined
      throw new Error(first ?? text(field(line, 'result')) ?? `${label} could not answer.`)
    }
    return []
  }
}

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1)

export const CLAUDE_CODE: Vendor = {
  id: 'claude-code',
  label: 'Claude Code',
  where: 'Your Claude subscription',
  binary: 'claude',
  install: { detail: 'Install Claude Code, sign in with your Claude plan, and your agents can think with Claude.', url: 'https://docs.claude.com/en/docs/claude-code/setup' },
  loginArgs: ['auth', 'login', '--claudeai'],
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
  read: readMessages('Claude Code'),
}

export const CODEX: Vendor = {
  id: 'codex',
  label: 'Codex',
  where: 'Your ChatGPT subscription',
  binary: 'codex',
  install: { detail: 'Install the Codex CLI, sign in with ChatGPT, and your agents can think with your ChatGPT plan.', url: 'https://developers.openai.com/codex/cli' },
  loginArgs: ['login'],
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
  read(line, state) {
    const kind = field(line, 'type')
    const item = field(line, 'item')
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
  loginArgs: ['login'],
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
