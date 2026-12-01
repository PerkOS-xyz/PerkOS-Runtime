import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { cliLines } from '../src/main/core/cli'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CODEX } from '../src/main/plugins/runtime-subscriptions/vendors'
import type { RuntimeChatRequest } from '../src/main/core/runtime'
import { supportsReview } from '../src/shared/review'

vi.mock('../src/main/core/cli', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/cli')>(),
  findCli: () => '/fake/codex',
  runCli: async () => ({ code: 0, stdout: 'codex-cli 1.0.0', stderr: '' }),
  cliLines: vi.fn(async function* () {
    yield { type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: approve' } }
  }),
}))

it('launches Codex reviews with read-only access even when the workspace grants full access', async () => {
  expect(supportsReview('codex')).toBe(true)
  const ctx = new Context()
  const vendor = {
    ...CODEX,
    modelCatalog: async () => [],
    account: async () => ({ signedIn: true, detail: '', models: [], defaultModel: '' }),
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-codex-review-')))
  const data = join(dir, 'Runtime [Data]')
  const workspace = join(dir, 'checkout')
  const legacy = join(data, 'worktrees', 'project', 'task')
  try {
    mkdirSync(workspace)
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(data, 'subscriptions.json'), JSON.stringify({ connected: ['codex'] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: data, vendors: [vendor] })
    const runtime = ctx.runtimes.get('codex')!
    const request: RuntimeChatRequest = {
      bot: { id: 'reviewer', name: 'Reviewer', role: 'reviewer', runtime: 'codex', model: 'test-model', instructions: 'Review the change.', createdAt: 0 },
      model: 'test-model',
      cliVersion: '1.0.0',
      messages: [{ role: 'user', content: 'Task diff', at: 0 }],
      signal: new AbortController().signal,
      workspace: { folder: workspace, access: 'full' },
    }

    const chunks = []
    for await (const chunk of runtime.chat({ ...request, reviewOnly: true })) chunks.push(chunk)
    const [binary, args, options] = vi.mocked(cliLines).mock.lastCall!
    expect(binary).toBe('/fake/codex')
    expect(args).toContain('default_permissions="perkos-data"')
    expect(args).toContain('permissions.perkos-data.extends=":read-only"')
    const deny = `${JSON.stringify(data)} = { "." = "deny" }`
    expect(args).toContain(`permissions.perkos-data.filesystem={ ${deny} }`)
    expect(args).toContain('approval_policy="never"')
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(options).toMatchObject({ cwd: workspace, input: expect.stringContaining('Task diff') })
    expect(chunks).toContainEqual({ type: 'text', delta: 'VERDICT: approve' })

    for await (const _ of runtime.chat(request)) { /* drain the turn */ }
    const fullArgs = vi.mocked(cliLines).mock.lastCall![1]
    expect(fullArgs).toContain(`permissions.perkos-data.filesystem={ ${deny}, ":root" = "write" }`)
    expect(fullArgs).not.toContain('--dangerously-bypass-approvals-and-sandbox')

    for await (const _ of runtime.chat({ ...request, workspace: { folder: legacy, access: 'ask' } })) { /* drain the turn */ }
    const askArgs = vi.mocked(cliLines).mock.lastCall![1]
    expect(askArgs).toContain('permissions.perkos-data.extends=":workspace"')
    expect(askArgs).toContain(`permissions.perkos-data.filesystem={ ${deny}, ":slash_tmp" = "read", ${JSON.stringify(legacy)} = { "." = "write" } }`)
    expect(askArgs).not.toContain('--dangerously-bypass-approvals-and-sandbox')

    const { workspace: _workspace, ...plainChat } = request
    for await (const _ of runtime.chat(plainChat)) { /* drain the turn */ }
    const chatArgs = vi.mocked(cliLines).mock.lastCall![1]
    expect(chatArgs).toContain('permissions.perkos-data.extends=":read-only"')
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
