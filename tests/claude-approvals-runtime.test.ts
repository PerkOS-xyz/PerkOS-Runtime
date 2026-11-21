import { execFileSync } from 'node:child_process'
/**
 * End-to-end: a fake `claude` CLI that asks the host's MCP endpoint over HTTP
 * for every tool, then prints the tool_result the host's decision would give.
 * The subscription runtime starts the HTTP server, multiplexes approvals onto
 * the chunk stream, and lets the test allow or refuse each one.
 */
import { realpathSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../src/shared/contract'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CLAUDE_CODE, type Vendor } from '../src/main/plugins/runtime-subscriptions/vendors'

// A live turn has its own ten-second abort budget. Give it time to abort and dispose its context.
vi.setConfig({ testTimeout: 20_000 })

let dir: string
let bin: string
const PATH = process.env['PATH']

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-live-approvals-'))
  bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  // A failing identity guard must never fall through to the person's gh login.
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 99\n')
  chmodSync(join(bin, 'gh'), 0o755)
  process.env['PATH'] = `${bin}${delimiter}${PATH ?? ''}`
})

afterEach(() => {
  process.env['PATH'] = PATH
  rmSync(dir, { recursive: true, force: true })
})

const as = (vendor: Vendor, binary: string): Vendor => ({ ...vendor, binary })

async function core(vendor: Vendor): Promise<Context> {
  writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ connected: [vendor.id] }))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(subscriptions, { dataDir: dir, vendors: [vendor] })
  return ctx
}

/**
 * A fake `claude` that reads --mcp-config to find the HTTP endpoint, calls the
 * MCP endpoint for each tool outside the allow list, and prints Claude-shaped
 * events on stdout for each decision. The call list is in $PERKOS_FAKE_CALLS
 * as JSON: an array of { name, input, id }.
 */
function fakeClaude(): void {
  const script = join(dir, 'fake-claude.mjs')
  writeFileSync(script, FAKE_CLAUDE_SCRIPT)
  const file = join(bin, 'fake-claude')
  // Metadata probes have no MCP configuration and need no Node process.
  writeFileSync(file, `#!/bin/sh
case "$1" in
  --version|--help|auth) exit 1 ;;
esac
exec node '${script.replaceAll("'", "'\\''")}' "$@"
`)
  chmodSync(file, 0o755)
}

const FAKE_CLAUDE_SCRIPT = `
import { writeFileSync } from 'node:fs'
import { argv, env, stdout } from 'node:process'
function arg(name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
// For the test that asks where a turn ran: its home, and whether it was given the key to ask for approvals.
if (env.PERKOS_FAKE_SEEN && arg('--mcp-config')) writeFileSync(env.PERKOS_FAKE_SEEN, JSON.stringify({ home: env.CLAUDE_CONFIG_DIR ?? null, key: Boolean(env.PERKOS_APPROVAL_MCP_BEARER) }))
const mcpConfig = JSON.parse(arg('--mcp-config') ?? '{}')
const server = Object.values(mcpConfig.mcpServers ?? {})[0]
const url = server.url
// As the real CLI does, a header may name a variable of its environment instead of holding the value.
const named = Object.fromEntries(Object.entries(server.headers ?? {}).map(([key, value]) => [key, value.replace(/\\$\\{(\\w+)\\}/g, (_, name) => env[name] ?? '')]))
const headers = { 'content-type': 'application/json', ...named }
const calls = JSON.parse(env.PERKOS_FAKE_CALLS ?? '[]')
let nextId = 0
async function rpc(body) {
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (response.status === 200) return response.json()
  return null
}
await rpc({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } } })
await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
await rpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' })
stdout.write(JSON.stringify({ type: 'system', subtype: 'init', permissionMode: 'default', mcp_servers: [{ name: 'perkos', status: 'connected' }] }) + '\\n')
for (const call of calls) {
  stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }] } }) + '\\n')
  const reply = await rpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'approval_prompt', arguments: { tool_name: call.name, input: call.input, tool_use_id: call.id } } })
  const payload = JSON.parse(reply.result.content[0].text)
  const isError = payload.behavior !== 'allow'
  const content = isError ? payload.message : 'ran ' + (call.input.command ?? call.input.file_path ?? call.name)
  stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, is_error: isError, content }] } }) + '\\n')
}
stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }) + '\\n')
`

const bot: Bot = { id: 'b1', name: 'Builder', role: 'builder', runtime: 'claude-code', model: '', instructions: 'Build.', createdAt: 0 }

describe('Claude Code live approvals, end to end', () => {
  it.each([
    ['project missing', 'task'], ['project non-git', 'task'], ['common directory', 'task'],
    ['no repo', 'now'], ['detached', 'now'], ['second no repo', 'now'], ['second detached', 'now'], ['second no repo with wrong branch', 'now'],
    ['wrong repo', 'task'], ['wrong branch', 'task'],
    ['pin base', 'drift'], ['pin origin', 'drift'], ['pin common', 'drift'], ['pin repo', 'drift'], ['pin branch', 'drift'],
    ['match', 'on'], ['no task worktree', 'silent'],
  ])('task startup decision table: %s', async (kind, expected) => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
    run(dir, 'init', '-q', '-b', 'work')
    run(dir, 'remote', 'add', 'origin', 'https://github.com/acme/project.git')
    run(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init')
    const project = mkdtempSync(join(tmpdir(), 'perkos-task-project-'))
    if (kind !== 'project non-git') run(project, 'init', '-q', '-b', 'work')
    if (kind === 'project missing') rmSync(project, { recursive: true })
    if (kind === 'no repo' || kind === 'no task worktree') run(dir, 'remote', 'remove', 'origin')
    if (kind === 'detached') run(dir, 'checkout', '--detach')
    if (kind === 'wrong repo') run(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git')
    if (kind === 'wrong branch' || kind === 'second no repo with wrong branch') run(dir, 'checkout', '-b', 'other')
    let workFolder = dir
    if (kind === 'no task worktree') {
      run(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init')
      workFolder = join(project, 'worktree')
      run(project, 'worktree', 'add', '-qb', 'task', workFolder)
    }
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    let identity: import('../src/main/plugins/runtime-subscriptions/github').GitHubIdentity | undefined = kind.startsWith('pin ') ? {
      repo: kind === 'pin repo' ? 'acme/old' : 'acme/project', branch: kind === 'pin branch' ? 'old' : 'work',
      base: kind === 'pin base' ? 'origin/old' : '', origin: kind === 'pin origin' ? 'git@github.com:acme/project.git' : 'https://github.com/acme/project.git',
      commonDir: kind === 'pin common' ? '/old/.git' : realpathSync.native(join(dir, '.git')), folder: realpathSync.native(dir),
    } : undefined
    const start = github.startGitHubServer
    const spy = vi.spyOn(github, 'startGitHubServer').mockImplementation(async options => {
      if (kind.startsWith('second ')) {
        // Mutate after the first real snapshot, at the next git read boundary.
        const { git } = await import('../src/main/core/git')
        let reads = 0
        return start({ ...options, git: async args => {
          if (args[0] === 'remote' && ++reads === 2) {
            if (kind.startsWith('second no repo')) run(dir, 'remote', 'remove', 'origin')
            else run(dir, 'checkout', '--detach')
          }
          const result = await git(dir, args)
          return result.code === 0 ? result.stdout.trim() : ''
        }, api: async path => path === 'user' ? { login: 'person' } : { default_branch: 'main' } })
      }
      return start({ ...options, api: async path => path === 'user' ? { login: 'person' } : { default_branch: 'main' } })
    })
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const turn = async (want: string) => {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: workFolder, access: 'ask', live: true, github: { identity, record: value => { identity = value }, ...(kind === 'no task worktree' ? {} : { task: { repo: 'acme/project', branch: 'work' } }), projectFolder: ['project missing', 'project non-git', 'common directory'].includes(kind) ? project : dir } } })) chunks.push(chunk)
      const notices = chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))
      const messages: Record<string, string> = {
        task: "GitHub tools are off: this folder no longer matches its task's GitHub repo and branch.",
        now: 'GitHub tools are off: this folder has no GitHub repo or branch right now.',
        drift: "GitHub tools are off: this folder's GitHub repo, branch or base changed since this chat started. Clear the chat to turn them on.",
      }
      expect(notices).toEqual(messages[want] ? [{ type: 'status', text: messages[want] }] : [])
      const result = await spy.mock.results.at(-1)!.value.catch(() => undefined)
      expect(Boolean(result)).toBe(want === 'on')
    }
    try {
      await turn(expected)
      if (expected === 'drift') { identity = undefined; await turn('on') }
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); rmSync(project, { recursive: true, force: true }); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it.each(['gitfile', 'commondir', 'untouched'].flatMap(kind => ['fresh', 'Clear'].map(phase => ({ kind, phase }))))('no-task project identity stays verified: $kind $phase', async ({ kind, phase }) => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
    for (const folder of [dir, join(dir, 'other')]) {
      mkdirSync(folder, { recursive: true })
      run(folder, 'init', '-q', '-b', 'main')
      run(folder, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'init')
      run(folder, 'remote', 'add', 'origin', 'https://github.com/acme/project.git')
    }
    const work = join(dir, 'work')
    const other = join(dir, 'other')
    run(dir, 'worktree', 'add', '-qb', 'work', work)
    const workGit = run(work, 'rev-parse', '--absolute-git-dir')
    if (phase === 'Clear') {
      const { startGitHubServer } = await import('../src/main/plugins/runtime-subscriptions/github')
      const initial = await startGitHubServer({ cwd: work, projectFolder: dir, api: async () => ({ default_branch: 'main' }) })
      await initial.stop() // Clear discards this verified chat's pin before the next turn.
    }
    if (kind === 'gitfile') {
      const target = join(dir, 'target')
      run(other, 'worktree', 'add', '-qb', 'work', target)
      const targetGit = run(target, 'rev-parse', '--absolute-git-dir')
      writeFileSync(join(work, '.git'), `gitdir: ${targetGit}\n`)
      writeFileSync(join(targetGit, 'gitdir'), join(work, '.git') + '\n')
    } else if (kind === 'commondir') writeFileSync(join(workGit, 'commondir'), join(other, '.git') + '\n')
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    const start = github.startGitHubServer
    const api = vi.fn(async () => ({ default_branch: 'main' }))
    const spy = vi.spyOn(github, 'startGitHubServer').mockImplementation(options => start({ ...options, api }))
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    let identity: import('../src/main/plugins/runtime-subscriptions/github').GitHubIdentity | undefined
    try {
      {
        identity = undefined
        api.mockClear()
        const chunks: RuntimeChunk[] = []
        for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: phase, at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: work, access: 'ask', live: true, github: { identity, record: value => { identity = value }, projectFolder: dir } } })) chunks.push(chunk)
        expect(chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))).toEqual([])
        const attempt = spy.mock.results.at(-1)!.value
        if (kind === 'untouched') expect(await attempt).toBeDefined()
        else { await expect(attempt).rejects.toThrow('GitHub tools unavailable: worktree common directory differs from its project.'); expect(api).not.toHaveBeenCalled() }
      }
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  }, 20000)

  it.each(['branch', 'project common directory'])('task mismatch notice survives Clear: %s', async kind => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
    run(dir, 'init', '-q', '-b', 'work')
    run(dir, 'remote', 'add', 'origin', 'https://github.com/acme/project.git')
    const project = join(dir, 'other-project')
    mkdirSync(project)
    run(project, 'init', '-q', '-b', 'work')
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    const start = github.startGitHubServer
    const api = vi.fn(async () => ({ default_branch: 'main' }))
    const spy = vi.spyOn(github, 'startGitHubServer').mockImplementation(options => start({ ...options, api }))
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    let identity: import('../src/main/plugins/runtime-subscriptions/github').GitHubIdentity | undefined
    const turn = async () => {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true, github: { identity, record: value => { identity = value }, task: { repo: 'acme/project', branch: kind === 'branch' ? 'task-branch' : 'work' }, projectFolder: kind === 'branch' ? dir : project } } })) chunks.push(chunk)
      expect(chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))).toEqual([{ type: 'status', text: "GitHub tools are off: this folder no longer matches its task's GitHub repo and branch." }])
    }
    try {
      await turn()
      identity = undefined // Clear discards the saved pin and history; the task destination persists.
      await turn()
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it.each(['repo', 'branch'])('reports the full-pin startup race as unavailable: %s', async missing => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    const start = github.startGitHubServer
    let snapshots = 0
    const git = async (args: string[]) => {
      if (args[0] === 'remote') { snapshots++; return missing === 'repo' && snapshots === 1 ? '' : 'https://github.com/acme/project.git' }
      if (args[0] === 'symbolic-ref') return missing === 'branch' && snapshots === 1 ? '' : 'refs/heads/work'
      return args[0] === 'config' ? 'origin/main' : '/host/.git'
    }
    const spy = vi.spyOn(github, 'startGitHubServer').mockImplementation(options => start({ ...options, git }))
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    try {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true, github: { record: () => {}, identity: { repo: 'acme/project', branch: 'work', base: 'origin/main', commonDir: '/host/.git', folder: dir } } } })) chunks.push(chunk)
      expect(chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))).toEqual([{ type: 'status', text: 'GitHub tools are off: this folder has no GitHub repo or branch right now.' }])
      expect(snapshots).toBe(2)
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it.each(['common directory', 'base'])('keeps the turn running with a notice when a pinned GitHub identity cannot start: %s', async field => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'ls' }, id: 'tu_drift' }])
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const chunks: RuntimeChunk[] = []
    execFileSync('git', ['init', '-q', '-b', 'work', dir])
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/project.git'], { cwd: dir })
    try {
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true, github: { identity: { repo: 'acme/project', branch: 'work', base: 'origin/main', commonDir: field === 'base' ? realpathSync.native(join(dir, '.git')) : '/missing/.git', folder: realpathSync.native(dir) }, record: () => {} } } })) chunks.push(chunk)
      expect(chunks).toContainEqual({ type: 'status', text: "GitHub tools are off: this folder's GitHub repo, branch or base changed since this chat started. Clear the chat to turn them on." })
      expect(chunks.some(chunk => chunk.type === 'tool' && chunk.tool.state === 'done')).toBe(true)
    } finally { await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it.each(['detached', 'non-GitHub'])('reports temporary %s drift and restores tools without clearing', async kind => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
    run('init', '-q', '-b', 'work')
    run('remote', 'add', 'origin', 'https://github.com/acme/project.git')
    run('config', 'branch.work.perkos-base', 'origin/main')
    run('-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial')
    let identity: import('../src/main/plugins/runtime-subscriptions/github').GitHubIdentity | undefined
    const start = github.startGitHubServer
    const spy = vi.spyOn(github, 'startGitHubServer')
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const turn = async () => {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true, github: { identity, record: value => { identity = value } } } })) chunks.push(chunk)
      return chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))
    }
    try {
      expect(await turn()).toEqual([])
      const pinned = identity
      if (kind === 'detached') run('checkout', '--detach')
      else run('remote', 'set-url', 'origin', 'https://example.com/acme/project.git')
      expect(await turn()).toEqual([{ type: 'status', text: 'GitHub tools are off: this folder has no GitHub repo or branch right now.' }])
      expect(identity).toBe(pinned)
      if (kind === 'detached') run('checkout', 'work')
      else run('remote', 'set-url', 'origin', 'https://github.com/acme/project.git')
      // Observe a successful server start on recovery, not merely an absent notice.
      let recovered = false
      spy.mockImplementation(async options => { const server = await start(options); recovered = true; return server })
      expect(await turn()).toEqual([])
      expect(recovered).toBe(true)
      expect(identity).toBe(pinned)
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it.each(['non-git', 'non-GitHub', 'detached', 'gh failure', 'empty pin'])('uses the right startup notice for %s', async kind => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    // Use the actual snapshot path for the silent cases.
    if (kind !== 'non-git') {
      execFileSync('git', ['init', '-q', '-b', 'work', dir])
      execFileSync('git', ['remote', 'add', 'origin', kind === 'non-GitHub' ? 'https://example.com/a/b.git' : 'https://github.com/acme/project.git'], { cwd: dir })
    }
    if (kind === 'detached') {
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: dir })
      execFileSync('git', ['checkout', '--detach'], { cwd: dir, stdio: 'pipe' })
    }
    const spy = kind === 'empty pin' ? vi.spyOn(github, 'startGitHubServer').mockRejectedValue(new Error('GitHub chat started without repository or branch.')) : kind === 'gh failure' ? vi.spyOn(github, 'startGitHubServer').mockRejectedValue(new Error('GitHub gh failure: host read failed.')) : undefined
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const chunks: RuntimeChunk[] = []
    try {
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true } })) chunks.push(chunk)
      const notices = chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))
      expect(notices).toEqual(kind === 'empty pin' ? [{ type: 'status', text: 'GitHub tools are off: this chat started before the folder had a GitHub repo or branch. Clear the chat to turn them on.' }] : kind === 'gh failure' ? [{ type: 'status', text: 'GitHub tools are off: GitHub could not be reached.' }] : [])
    } finally { spy?.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })


  it.each(['GitLab branch', 'plain folder initialized', 'missing origin becomes GitLab'])('stays silent across turns: %s', async kind => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
    if (kind !== 'plain folder initialized') run('init', '-q', '-b', 'main')
    if (kind === 'GitLab branch') run('remote', 'add', 'origin', 'https://gitlab.com/acme/project.git')
    let identity: import('../src/main/plugins/runtime-subscriptions/github').GitHubIdentity | undefined
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const turn = async () => {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10000), workspace: { folder: dir, access: 'ask', live: true, github: { identity, record: value => { identity = value } } } })) chunks.push(chunk)
      expect(identity).toBeDefined()
      expect(chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))).toEqual([])
    }
    try {
      await turn()
      if (kind === 'GitLab branch') run('checkout', '-b', 'feature')
      else if (kind === 'plain folder initialized') run('init', '-q', '-b', 'main')
      else run('remote', 'add', 'origin', 'https://gitlab.com/acme/project.git')
      await turn()
      await turn()
    } finally { await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it('shows no GitHub notice when startup is stopped or cleared', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = '[]'
    const github = await import('../src/main/plugins/runtime-subscriptions/github')
    const controller = new AbortController()
    const spy = vi.spyOn(github, 'startGitHubServer').mockImplementation(async () => {
      controller.abort()
      throw new Error('GitHub identity drift: changed during startup')
    })
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const chunks: RuntimeChunk[] = []
    try {
      try {
        for await (const chunk of ctx.runtimes.get('claude-code')!.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: controller.signal, workspace: { folder: dir, access: 'ask', live: true } })) chunks.push(chunk)
      } catch { /* The stopped turn may reject. */ }
      expect(chunks.filter(chunk => chunk.type === 'status' && chunk.text.startsWith('GitHub tools are off:'))).toEqual([])
    } finally { spy.mockRestore(); await ctx.fiber.dispose(); delete process.env['PERKOS_FAKE_CALLS'] }
  })

  it('auto-allows a Bash command on the host allow list, without emitting an approval chunk', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'ls' }, id: 'tu_1' }])
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const runtime = ctx.runtimes.get('claude-code')!
    const chunks: RuntimeChunk[] = []
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    try {
      for await (const chunk of runtime.chat({
        bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10_000),
        workspace: { folder, access: 'ask', live: true },
      })) chunks.push(chunk)
      // Host matched `Bash(ls:*)` and allowed without asking: no approval chunks, tool ran and ended `done`.
      expect(chunks.filter(c => c.type === 'approval')).toEqual([])
      const tools = chunks.filter(c => c.type === 'tool')
      expect(tools).toHaveLength(2)
      expect(tools[1]).toMatchObject({ type: 'tool', tool: { state: 'done' } })
    } finally {
      await ctx.fiber.dispose()
      delete process.env['PERKOS_FAKE_CALLS']
    }
  })

  it('runs a turn with live approvals in the agents\' own home when the person chose one, with the key to ask for approvals', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'ls' }, id: 'tu_1' }])
    process.env['PERKOS_FAKE_SEEN'] = join(dir, 'seen.json')
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const runtime = ctx.runtimes.get('claude-code')!
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    const turn = async (): Promise<{ home: string | null; key: boolean }> => {
      const chunks: RuntimeChunk[] = []
      for await (const chunk of runtime.chat({ bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10_000), workspace: { folder, access: 'ask', live: true } })) chunks.push(chunk)
      expect(chunks.filter(c => c.type === 'tool').at(-1)).toMatchObject({ type: 'tool', tool: { state: 'done' } })
      return JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')) as { home: string | null; key: boolean }
    }
    try {
      expect(await turn()).toEqual({ home: null, key: true })
      await runtime.act?.('own-home')
      expect(await turn()).toEqual({ home: join(dir, 'accounts', 'claude-code'), key: true })
    } finally {
      await ctx.fiber.dispose()
      delete process.env['PERKOS_FAKE_CALLS']
      delete process.env['PERKOS_FAKE_SEEN']
    }
  })

  it('emits an approval chunk for a command outside the allow list, and allowing it lets Claude run it', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'date' }, id: 'tu_1' }])
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const runtime = ctx.runtimes.get('claude-code')!
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    const chunks: RuntimeChunk[] = []
    const iterator = runtime.chat({
      bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10_000),
      workspace: { folder, access: 'ask', live: true },
    })[Symbol.asyncIterator]()
    try {
      // Pull chunks until an asking approval appears, then allow.
      for (;;) {
        const { value, done } = await iterator.next()
        if (done) break
        chunks.push(value)
        if (value.type === 'approval' && value.approval.state === 'asking' && value.answer !== undefined) {
          value.answer(true)
        }
      }
      const asks = chunks.filter(c => c.type === 'approval' && c.approval.state === 'asking')
      const settled = chunks.filter(c => c.type === 'approval' && c.approval.state === 'allowed')
      expect(asks).toHaveLength(1)
      expect(settled).toHaveLength(1)
      const tools = chunks.filter(c => c.type === 'tool')
      expect(tools[tools.length - 1]).toMatchObject({ tool: { state: 'done' } })
    } finally {
      await ctx.fiber.dispose()
      delete process.env['PERKOS_FAKE_CALLS']
    }
  })

  it('refuses a command outside the allow list when the person refuses, and marks the tool failed', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'date' }, id: 'tu_1' }])
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const runtime = ctx.runtimes.get('claude-code')!
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    const chunks: RuntimeChunk[] = []
    const iterator = runtime.chat({
      bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: AbortSignal.timeout(10_000),
      workspace: { folder, access: 'ask', live: true },
    })[Symbol.asyncIterator]()
    try {
      for (;;) {
        const { value, done } = await iterator.next()
        if (done) break
        chunks.push(value)
        if (value.type === 'approval' && value.approval.state === 'asking' && value.answer !== undefined) {
          value.answer(false)
        }
      }
      const refused = chunks.find(c => c.type === 'approval' && c.approval.state === 'refused')
      expect(refused).toBeDefined()
      const lastTool = chunks.filter(c => c.type === 'tool').at(-1)
      expect(lastTool).toMatchObject({ tool: { state: 'failed' } })
    } finally {
      await ctx.fiber.dispose()
      delete process.env['PERKOS_FAKE_CALLS']
    }
  })

  it('withdraws an approval nobody answered when the turn stops', async () => {
    fakeClaude()
    process.env['PERKOS_FAKE_CALLS'] = JSON.stringify([{ name: 'Bash', input: { command: 'date' }, id: 'tu_1' }])
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const runtime = ctx.runtimes.get('claude-code')!
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    const controller = new AbortController()
    const chunks: RuntimeChunk[] = []
    const iterator = runtime.chat({
      bot, model: '', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: controller.signal,
      workspace: { folder, access: 'ask', live: true },
    })[Symbol.asyncIterator]()
    try {
      for (;;) {
        const { value, done } = await iterator.next()
        if (done) break
        chunks.push(value)
        if (value.type === 'approval' && value.approval.state === 'asking') {
          // Do not answer; stop the turn.
          controller.abort()
        }
      }
    } catch { /* abort can throw */ } finally {
      // The one approval that appeared ended as withdrawn.
      const withdrawn = chunks.find(c => c.type === 'approval' && c.approval.state === 'withdrawn')
      expect(withdrawn).toBeDefined()
      await ctx.fiber.dispose()
      delete process.env['PERKOS_FAKE_CALLS']
    }
  })

  it('board tasks keep dontAsk: no approval chunks even for a command outside the allow list', async () => {
    fakeClaude()
    // With `live: false` (board task) the runtime does not start the MCP server, so
    // Claude would be invoked with no `--mcp-config`. Our fake CLI expects one;
    // instead we check that the args do not carry any MCP wiring.
    const ctx = await core(as(CLAUDE_CODE, 'fake-claude'))
    const folder = mkdtempSync(join(tmpdir(), 'folder-'))
    // Peek at the args the vendor builds for a board task (live not set).
    const { args } = CLAUDE_CODE.agent!({ system: 'X', prompt: 'Y', model: '', cwd: folder, access: 'ask' })
    expect(args).toContain('dontAsk')
    expect(args).not.toContain('--mcp-config')
    expect(args).not.toContain('--permission-prompt-tool')
    await ctx.fiber.dispose()
  })
})
