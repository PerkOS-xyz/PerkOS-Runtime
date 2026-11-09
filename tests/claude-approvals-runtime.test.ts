/**
 * End-to-end: a fake `claude` CLI that asks the host's MCP endpoint over HTTP
 * for every tool, then prints the tool_result the host's decision would give.
 * The subscription runtime starts the HTTP server, multiplexes approvals onto
 * the chunk stream, and lets the test allow or refuse each one.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Bot } from '../src/shared/contract'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CLAUDE_CODE, type Vendor } from '../src/main/plugins/runtime-subscriptions/vendors'

let dir: string
let bin: string
const PATH = process.env['PATH']

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-live-approvals-'))
  bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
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
  writeFileSync(file, `#!/bin/sh\nexec node ${script} "$@"\n`)
  chmodSync(file, 0o755)
}

const FAKE_CLAUDE_SCRIPT = `
import { argv, env, stdout } from 'node:process'
function arg(name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const mcpConfig = JSON.parse(arg('--mcp-config') ?? '{}')
const server = Object.values(mcpConfig.mcpServers ?? {})[0]
const url = server.url
const headers = { 'content-type': 'application/json', ...(server.headers ?? {}) }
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
