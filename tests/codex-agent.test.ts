import { describe, expect, it } from 'vitest'
import { CODEX, type AgentInput } from '../src/main/plugins/runtime-subscriptions/vendors'

const input: AgentInput = { system: 'Review this project', prompt: '--inspect repo', model: 'o4-mini', cwd: '/tmp/task worktree', access: 'ask' }

const ISO_FLAGS = ['--ignore-user-config', '--ignore-rules']

const FEAT_FLAGS = [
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

describe('Codex agent args (CLI 0.164)', () => {
  it('carries both isolation flags and all feature overrides in chat mode', () => {
    const { args } = CODEX.chat(input)
    expect(args).toEqual(expect.arrayContaining([...ISO_FLAGS, ...FEAT_FLAGS, 'exec', '--json', '--sandbox', 'read-only', '-']))
    expect(args).toEqual(expect.arrayContaining(['-m', 'o4-mini']))
    expect(args).toContain('-C')
  })

  it('carries both isolation flags and all feature overrides in full access agent mode', () => {
    const { args } = CODEX.agent!({ ...input, access: 'full' })
    expect(args).toEqual(expect.arrayContaining([...ISO_FLAGS, ...FEAT_FLAGS, 'exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '-']))
    expect(args).toEqual(expect.arrayContaining(['-m', 'o4-mini']))
    expect(args.join(' ')).not.toContain('sandbox_workspace_write.')
  })

  it('carries both isolation flags and all feature overrides in Ask first agent mode', () => {
    const { args } = CODEX.agent!(input)
    expect(args).toEqual(expect.arrayContaining([...ISO_FLAGS, ...FEAT_FLAGS, 'exec', '--json', '--sandbox', 'workspace-write', '-']))
    expect(args).toEqual(expect.arrayContaining(['-m', 'o4-mini']))
    expect(args).toEqual(expect.arrayContaining(['-c', 'sandbox_workspace_write.network_access=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'approval_policy="never"']))
  })

  it('passes the model explicitly when given, omits -m when empty', () => {
    expect(CODEX.chat({ ...input, model: 'codex-mini-latest' }).args).toEqual(expect.arrayContaining(['-m', 'codex-mini-latest']))
    expect(CODEX.chat({ ...input, model: '' }).args).not.toContain('-m')
    expect(CODEX.agent!({ ...input, model: '', access: 'full' }).args).not.toContain('-m')
  })
})

it('passes the selected effort as a Codex override in chat and folder runs', () => {
  for (const args of [CODEX.chat({ ...input, effort: 'high' }).args, CODEX.agent!({ ...input, effort: 'high' }).args]) {
    expect(args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort="high"']))
  }
  expect(CODEX.chat(input).args.join(' ')).not.toContain('model_reasoning_effort')
})
