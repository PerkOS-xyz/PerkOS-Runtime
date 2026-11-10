/** Real installed-Claude Ask-first smoke test; never grants Bash access. */
import { execFileSync } from 'node:child_process'
import { startGitHubServer, GITHUB_TOKEN_ENV } from '../src/main/plugins/runtime-subscriptions/github'
import { startApprovalsServer } from '../src/main/plugins/runtime-subscriptions/approvals'
import { CLAUDE_CODE } from '../src/main/plugins/runtime-subscriptions/vendors'
import { findCli, cliLines } from '../src/main/core/cli'

const cwd = process.cwd()
const github = await startGitHubServer({ cwd })
const approvals = await startApprovalsServer({ onApproval: async () => ({ behavior: 'deny', message: 'Use the read-only perkos_github tools.' }) })
try {
  const { args, stdin } = CLAUDE_CODE.agent!({ cwd, access: 'ask', model: '', system: 'Use only the three perkos_github MCP tools for GitHub reads. Do not use Bash.', prompt: 'Call github_status, pr_status and pr_threads once each and briefly report the results.', approvals: { url: approvals.url, token: approvals.token, toolName: approvals.toolName, github: { url: github.url } } })
  if (args.join(' ').includes(github.token)) throw new Error('GitHub bearer leaked into arguments')
  // cliLines launches the exact runtime path and supplies the bearer only in env.
  let calls = new Set<string>()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 90000)
  let psChecked = false
  let psFailed = false
  const psTimer = setInterval(() => {
    if (psFailed) return
    try {
    const ps = execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8' })
    if ((ps.includes(github.token) || ps.includes(approvals.token))) { controller.abort(); psFailed = true; console.error('FAIL: bearer visible in ps args'); return }
    psChecked = true
    } catch { psFailed = true; console.error('ps check unavailable in this sandbox') }
  }, 1000)
  try {
    for await (const line of cliLines(findCli('claude') ?? 'claude', args, { cwd, signal: controller.signal, ...(stdin ? { input: stdin } : {}), env: { [GITHUB_TOKEN_ENV]: github.token, PERKOS_APPROVAL_MCP_BEARER: approvals.token } })) {
      const msg = line as any
      for (const block of msg?.message?.content ?? []) {
        if (block.type === 'tool_use') {
          console.log('tool:', block.name)
          if (block.name === 'Bash') throw new Error('Unexpected Bash call')
          calls.add(block.name)
        }
      }
      if (msg?.type === 'result') console.log('result:', msg.subtype)
    }
    for (const name of ['github_status', 'pr_status', 'pr_threads']) if (!calls.has(`mcp__perkos_github__${name}`)) throw new Error(`Missing real tool call: ${name}`)
    console.log('PASS: three MCP calls, no Bash')
    if (!psChecked || psFailed) throw new Error('Process arguments verification incomplete')
    console.log('PASS: bearer absent from ps args')
  } finally { clearTimeout(timeout); clearInterval(psTimer) }
} finally { await github.stop(); await approvals.stop() }
