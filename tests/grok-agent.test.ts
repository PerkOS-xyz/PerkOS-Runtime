import { describe, expect, it } from 'vitest'
import { GROK, CLAUDE_ASK_TOOLS, grokFailure, type AgentInput, type ReadState } from '../src/main/plugins/runtime-subscriptions/vendors'

const input: AgentInput = { system: 'Review this project', prompt: '--inspect repo', model: 'grok-4.7', cwd: '/tmp/task worktree', access: 'ask' }

describe('Grok agent (CLI 1.0.77)', () => {
  it('runs headlessly in the task folder with its coding tools and system prompt', () => {
    const { args } = GROK.agent!({ ...input, access: 'full' })
    expect(args).toContain('--single=--inspect repo')
    expect(args).toEqual(expect.arrayContaining(['--cwd', input.cwd, '-m', 'grok-4.7', '--output-format', 'streaming-messages-json', '--include-partial-messages', '--rules=Review this project']))
    expect(args).not.toContain('--tools')
    expect(args).not.toContain('--max-turns')
    expect(args.some(arg => arg.startsWith('--system-prompt-override'))).toBe(false)
  })

  it('refuses Ask first before spawning, including custom rules and live requests', () => {
    expect(() => GROK.agent!(input)).toThrow('cannot isolate the task allow list')
    expect(() => GROK.agent!({ ...input, allow: ['gh pr view'] })).toThrow('Ask first is unavailable')
    expect(() => GROK.agent!({ ...input, approvals: { url: 'http://localhost', token: 'secret', toolName: 'approve' } })).toThrow('Ask first is unavailable')
    expect(CLAUDE_ASK_TOOLS.some(rule => rule.includes('gh pr'))).toBe(false)
  })

  it('only bypasses permissions for explicit full access', () => {
    const { args } = GROK.agent!({ ...input, access: 'full', model: '' })
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']))
    expect(args).not.toContain('--allow')
    expect(args).not.toContain('-m')
  })

  it('turns the real stderr refusal into a failed-run message', () => {
    expect(grokFailure('permission required: Execute `rm README.md` was not run, as a headless run cannot ask for approval')).toBe('Denied: rm README.md')
    expect(grokFailure('Network failed')).toBe('Network failed')
  })

  it('keeps chat tool-free and limited to one turn', () => {
    const { args } = GROK.chat(input)
    expect(args).toEqual(expect.arrayContaining(['--tools', '', '--max-turns', '1']))
  })

  it('reads Messages deltas and real Grok tool names, and retains legacy denials', () => {
    const state: ReadState = { streamed: false, folder: input.cwd }
    expect(GROK.read({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Review' } } }, state)).toEqual([{ type: 'text', delta: 'Review' }])
    const chunks = GROK.read({ type: 'assistant', message: { content: [{ type: 'text', text: 'Review' }, { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'README.md' } }] } }, state)
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'tool', tool: { id: 'read', state: 'running' } })
    expect(GROK.read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'repo contents' }] } }, state)).toMatchObject([{ type: 'tool', tool: { id: 'read', state: 'done', output: 'repo contents' } }])
    expect(GROK.read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cmd', name: 'run_terminal_command', input: { command: 'gh pr view' } }] } }, state)).toMatchObject([{ type: 'tool', tool: { name: 'run_terminal_command', title: '$ gh pr view', state: 'running' } }])
    expect(GROK.read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cmd', content: 'PR details', is_error: false }] } }, state)).toMatchObject([{ type: 'tool', tool: { id: 'cmd', state: 'done', output: 'PR details' } }])
    expect(GROK.read({ type: 'result', is_error: false, permission_denials: [{ tool_use_id: 'denied', tool_name: 'Bash', tool_input: { command: 'gh pr merge 123' } }] }, state)).toEqual([{ type: 'command', outcome: 'denied', input: { command: 'gh pr merge 123' } }, { type: 'text', delta: '\n\nDenied: Bash(gh pr merge 123)' }])
  })

  it('surfaces execution errors, including the observed scratch-session failure', () => {
    expect(() => GROK.read({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Could not create session: FS_PERMISSION_DENIED'] }, { streamed: false })).toThrow('FS_PERMISSION_DENIED')
  })
})
