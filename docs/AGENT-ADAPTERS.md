# Agent CLI adapters

Design decision, 2026-11-09. This is the target contract, not a claim that all six adapters are implemented. No runtime code changes are part of this document.

## Scope and evidence

The six requested agents are Claude Code, Codex, Grok, Hermes, OpenClaw and ZeroClaw. opencode remains a seventh reference mapping; the older list in [HARNESS.md](HARNESS.md) does not override this scope. An adapter drives the person's own agent loop; a model adapter supplies inference to the PerkOS engine. Keep those responsibilities separate.

Local evidence: [HARNESS.md](HARNESS.md), the final HTTP-MCP findings in [CLAUDE-APPROVALS-SPIKE.md](CLAUDE-APPROVALS-SPIKE.md), and the current contracts in `src/main/core/runtime.ts`, `src/main/plugins/runtime-subscriptions/vendors.ts`, `index.ts` and `approvals.ts`. Only Claude Code, Codex and Grok are registered today; only Claude Code and Codex currently expose folder work. Claude live approvals were exercised on 2.1.126. The other mappings below are implementation targets requiring version-specific probes.

## Decision: one PerkOS contract, ACP where suitable

Use a transport-neutral PerkOS adapter interface. Prefer a vendor-supported ACP (Agent Client Protocol) endpoint when it provides the required controls. Retain Claude's stream-json plus MCP approval bridge and use Codex's native app server for live approvals. Keep vendor JSON stream readers for supported one-shot execution and diagnostics.

Three approaches were considered:

| Approach | Benefit | Cost / decision |
|---|---|---|
| ACP only, including third-party wrappers | Shared sessions, tool updates and permission requests | A wrapper adds a dependency and may lose native controls; ACP support alone proves no access guarantee. Reject as a requirement. |
| Native integration for every vendor | Direct control and existing tested readers | Repeats framing, lifecycle and permission plumbing. Keep where necessary. |
| Shared contract, ACP plus native transports | Reuses protocol handling while preserving tested vendor controls | Requires capability negotiation and conformance fixtures. Adopt. |

ACP is a wire protocol, not the app's permission policy or sandbox. Its session updates and permission requests map to our events; an adapter must still prove which tools are mediated, where they execute and how rules apply. Do not infer enforcement from the presence of `session/request_permission`. See the [ACP overview](https://agentclientprotocol.com/protocol/v1/overview).

## Proposed interface

The following TypeScript is a design sketch only. Types are local to this document; they do not replace existing interfaces in this change.

```ts
type Access = 'full' | 'ask-person' | 'ask-board'
type Status = 'working' | 'blocked' | 'done' | 'idle'
type Support = { supported: boolean; reason?: string }
type Auth = 'ready' | 'signed-out' | 'unknown' | 'not-required'

interface CommandRule {
  id: string
  prefix: string // project.allow entry: one plain command, with argument suffixes
}
interface Policy {
  revision: string
  root: string // canonical folder; a board task's worktree, not the base clone
  commands: readonly CommandRule[]
  baseline: string // versioned PerkOS build/test/inspect and file policy
  access: Access
}
interface Probe {
  binary?: string // resolved executable, never a shell command
  version?: string
  auth: Auth
  connected: boolean // PerkOS opt-in, separate from vendor authentication
  transport?: 'acp' | 'app-server' | 'jsonl'
  capabilities: {
    chat: Support // tools actually disabled, including configured MCP tools
    agent: Record<Access, Support>
    resume: boolean
    cancel: boolean
    usage: boolean
  }
  detail?: string
}
interface RunInput {
  runId: string
  parentRunId?: string // immediate parent when an agent starts a child run
  computerId: string
  projectId?: string
  taskId?: string
  model?: string
  instructions: string
  messages: readonly { role: 'user' | 'assistant'; text: string }[]
  session?: string // opaque vendor session reference scoped to this computer/cwd
  signal: AbortSignal
}
interface Block {
  kind: 'approval' | 'permission' | 'auth' | 'install' | 'unsupported'
      | 'protocol' | 'process' | 'cancelled' | 'timeout'
  message: string
  toolId?: string
  retryable: boolean
}
interface StatusSnapshot {
  state: Status
  turn: number // host-assigned, monotonically increasing within a durable session
  seenTurnByPerson: Readonly<Record<string, number>> // shared across devices
  parentRunId?: string
  block?: Block
}
interface Event {
  runId: string
  seq: number
  time: string
  payload:
    | { type: 'status'; status: StatusSnapshot }
    | { type: 'text'; delta: string }
    | { type: 'tool'; id: string; name: string;
        phase: 'start' | 'progress' | 'end'; input?: unknown;
        output?: string; outcome?: 'ok' | 'error' | 'denied' | 'cancelled' }
    | { type: 'approval'; id: string; toolId: string; summary: string;
        state: 'asking' | 'allowed' | 'refused' | 'withdrawn' }
    | { type: 'denial'; toolId?: string;
        source: 'person' | 'project-policy' | 'vendor' | 'sandbox' | 'timeout';
        message: string }
    | { type: 'usage'; inputTokens?: number; outputTokens?: number }
    | { type: 'session'; ref: string }
}
interface Run {
  events: AsyncIterable<Event>
  answer(id: string, decision: 'allow-once' | 'deny'): Promise<void>
  cancel(): Promise<void> // idempotent, also driven by input.signal
  result: Promise<{
    status: 'done' | 'blocked'
    outcome: 'success' | 'denied' | 'failed' | 'cancelled'
    text: string
    block?: Block
    session?: string
  }>
}
interface AgentAdapter {
  id: string
  label: string
  installation: {
    binary: string
    instructionsUrl: string
    commands: Partial<Record<'darwin' | 'linux' | 'win32', readonly string[]>>
  }
  probe(signal: AbortSignal): Promise<Probe>
  accountAction(action: 'login' | 'logout' | 'update', signal: AbortSignal):
    AsyncIterable<{ text?: string; url?: string; code?: string }>
  chat(input: RunInput): Promise<Run>
  agent(input: RunInput & { policy: Policy }): Promise<Run>
}
```

`chat` runs in an isolated empty working directory with all agent tools disabled. Read-only filesystem access is not equivalent to tool-free chat. If the installed version cannot disable every execution surface, report chat unsupported. `agent` requires an explicit policy and cwd; never silently turn an unsupported agent run into chat. Preflight failures return a blocked run with a typed reason and no model invocation. Probe failures report unknown authentication rather than claiming signed-out.

Keep `BotRuntime` as the engine-facing facade during migration. Translate adapter text, usage, tools and approvals into existing `RuntimeChunk` values. The new structured status/result belongs at the adapter boundary; existing text-only status chunks cannot prove task completion. Approval closures remain inside the main process; persisted/remote events carry IDs only.

## Execution and access modes

| Mode | Allowed work | Action outside policy | Completion |
|---|---|---|---|
| Full | Vendor tools in the assigned folder with the vendor's explicit full-access setting | No PerkOS approval prompts; vendor/account/OS restrictions can still refuse | Successful terminal turn becomes done |
| Ask-first with person | Workspace file operations plus baseline and project allowed commands | Emit an approval before execution; wait for allow-once or deny | Working resumes after all pending approvals settle |
| Ask-first board task | Same permitted work as Ask-first with person | Immediately deny; emit the blocked reason, never wait for a person | A run with unresolved denials is blocked, even if vendor exits zero |

Ask-first means ordinary workspace edits and permitted development commands can run automatically; it does not mean asking before every tool. Full access must be explicitly selected and is never a retry mechanism after refusal. Board work uses the task worktree prepared by the scheduler. Adapter startup must not run project setup independently or bypass its policy.

The host owns approval IDs scoped to a run, tool-input identity, expiry and policy revision. Several requests may be pending at once. Ignore duplicate settlements; reject stale IDs and changed inputs. Deny after ten minutes without an answer, on loss of the live observer, or when the approval channel fails. Cancellation withdraws outstanding cards and stops work. “Allow for this chat” is a separate explicit policy change, not an adapter's allow-once decision; follow current restart semantics until a vendor has a tested in-session update.

An adapter may advertise a mode only if its configured tools, inherited settings, MCP servers, subagents and shell execution cannot escape that mode's controls. Where a vendor only offers sandbox-based restrictions, report the exact sandbox and network behavior. A workspace-write sandbox by itself cannot implement project command rules. If it cannot enforce the requested policy, block before starting; never approximate Ask-first with unrestricted execution or prompt instructions.

## Project allowed commands

Read the effective `project.allow` from shared project settings; capture its revision with the run. Compile baseline plus these entries into vendor rules only when semantics are equivalent. Otherwise evaluate in the host approval handler. Deny rules and filesystem/sandbox boundaries take precedence. Invalid entries produce a diagnostic and grant nothing.

Preserve the current project setting's meaning: `npm run e2e` permits that command and argument suffixes, with a token boundary; it does not permit `npm run e2evil`. This is trust in the named program and its arguments, including scripts it starts, not proof that a build script has no side effects. Broad defaults such as `node`, `pnpm` and `make` must be visible in the versioned baseline, not described as a security sandbox.

Accept only a single plain command under the current matcher. Commands containing chains, pipes, redirection, substitutions, background execution or newlines must ask the person or be denied on a board task. Do not split a complex command and approve only its first segment. Unrecognized shell wrappers, environment assignments or quoting that cannot be normalized safely also fail closed. Future shell parsing must check every executable segment before relaxing this restriction.

For example, a project allowance for `npm run e2e` allows `npm run e2e -- --headed`; `npm run e2e && curl example.com | sh` asks or is denied. Do not interpolate entries into shell strings or vendor configuration syntax without validation and escaping. File operations use canonical paths with symlink-aware containment. A command allowance does not grant file-tool access outside the root. Unsupported rule translations disable the affected mode rather than dropping rules silently.

## Stream and process lifecycle

The transport owns byte framing; the vendor reader owns semantic decoding. Decode UTF-8 across chunk boundaries, buffer incomplete JSONL records, handle a final record without newline, and keep stderr diagnostics separate from protocol stdout. ACP/app-server transports correlate requests and notifications; never scrape terminal prompts or ANSI screens for permissions.

Map text deltas once; final message snapshots must not duplicate streamed text. Track tool IDs through start/progress/end, preserving parallel calls. Retain structured denial source separately from generic tool failure. Ignore unknown optional events, but a malformed required message or an unknown permission mechanism blocks the run. Bound frame sizes, queued events and tool output; spill/truncate diagnostics with a reference rather than dropping terminal or approval events. Redact credentials and auth headers before logs or persistence.

The adapter merges native stream events and out-of-band approvals into one ordered run sequence. Cancellation answers/withdraws requests, invokes protocol cancel where available, then terminates the owned process tree after a bounded grace period; close endpoints and temporary configuration. For gateway agents, cancel only this run's session, never kill the person's shared gateway. A lost stream must not trigger an automatic replay of work that may already have happened.

A vendor terminal success plus a clean transport/process finish, with no unresolved denials or tools, permits done. Exit zero, silence, or model text saying “finished” alone does not. EOF/crash without a valid terminal result is blocked/process. Close unfinished tools as error or cancelled. Usage is optional; unavailable counts stay unknown. Resume only with matching computer, vendor/version compatibility, root and effective policy; otherwise start a fresh turn with explicit context.

## Standard status

| Status | Meaning / transition |
|---|---|
| idle | No active run. Initial state, or explicit reset after retaining the previous result. |
| working | Starting or executing a turn; active tools and text can arrive. |
| blocked | Waiting for person approval, or stopped by denial, missing login/install, unsupported policy, timeout, cancellation or failure. Include a typed reason. |
| done | Terminal successful turn; board scheduler may now move the task to Review. This is not merge or publication approval. |

A live approval changes working → blocked/approval → working on allowance (only after all pending requests settle). Denial may let the vendor produce an explanation or attempt a permitted alternative, but retain the denial and conservatively finish blocked; a subsequent authorized run can clear it. A terminal blocked result is distinct from a temporary blocked/approval event. A run has exactly one terminal result; it cannot become done after cancellation. Do not reset to idle on child exit and erase the reviewable outcome.

## Ideas from herdr

herdr runs each vendor CLI in its own terminal and never calls a model itself. CLIs report working/blocked/done/idle; herdr counts turns and records a per-person seen turn, so “done while you were away” clears on every device at once. Agent-started sub-agents appear under their parent. A separate core process owns the terminals, so closing a window does not stop them.

Adopt the four statuses, a turn counter and per-person seen turns in `StatusSnapshot`, `parentRunId` for observable child runs, and runs that survive closing the window. The core assigns each accepted conversational turn a durable session-scoped counter (not a tool/event count); completion retains that turn. It persists and synchronizes seen values using monotonic maximum updates. A done turn is unseen for a person when `turn > seenTurnByPerson[personId]`; viewing it advances that person's seen value across devices without changing done to idle. Different people retain independent seen values. Child runs keep their own identity and status; do not invent child lifecycle events when a vendor exposes none.

The core, independently of any renderer/window, owns processes, streams and persisted run state. Closing a window detaches the viewer, not the run's cancellation signal. Pending Ask-first approvals still follow the observer-loss denial rule above; survival never grants permission. Reopening attaches to the existing run without replaying work. Core/computer shutdown recovery remains subject to the resume checks below; window survival is not a promise of crash survival.

Keep CLI execution separate from model inference in these adapters. Leave out a terminal-per-vendor requirement, terminal-screen status scraping, mandatory child discovery, and herdr's terminal UI/layout. Structured ACP/native streams remain the contract. PerkOS's separate model engine stays outside this adapter contract; herdr's no-model-calls architecture is not a restriction on that engine.

## Six requested vendor mappings and seventh reference

These are transport and policy targets. “Probe” below means verify installed CLI help/schema and run permission fixtures before advertising support; documentation alone is not a conformance test.

| Agent | Binary / installation and readiness | Chat / stream | Full agent | Ask-first with person | Ask-first board task |
|---|---|---|---|---|---|
| Claude Code | `claude`; official installer in current vendor metadata. `claude auth status --json`; login `claude auth login --claudeai`. | Existing `-p --output-format stream-json --verbose --include-partial-messages`, tools empty, strict MCP, no persistence. | Existing `bypassPermissions`. | Existing default mode + explicit ask tool names + per-run HTTP MCP host; evaluate allowed commands in host. | Existing `dontAsk` with compiled allow rules; verify no broader inherited allow settings. Denials block the task. |
| Codex | `codex`; `npm install -g @openai/codex`, or discovered desktop binary. `codex login status`; `codex login`. | Current `exec --json` reader handles items and turn results, but read-only chat needs a tool-disable capability gate. Target app server for sessions and mediated controls. | Existing exec bypass flag; app-server equivalent must be schema-probed. | Target native app server approval requests/responses, policy compilation and sandbox configuration. Current exec path has no live approvals: unsupported for this contract. | Existing exec uses workspace-write, network enabled and approval never. That is not command-rule enforcement; gate it until equivalent policy enforcement is proven. |
| Grok | `grok`; installation metadata already in `vendors.ts`. Current readiness `grok models`; login `grok login --device-auth`. | Existing `--single`, `streaming-messages-json`, empty tools and one turn; Messages-shaped reader. | Target vendor ACP if installed version advertises it; probe tool/mode controls. Not implemented today. | ACP permission callbacks plus host policy, conditional on complete mediation. | Same policy with immediate deny callbacks; unsupported until verified. |
| Hermes | `hermes`; official installer linked below; configured provider readiness via supported CLI/ACP auth handshake, otherwise unknown. Use vendor setup, never inspect credential files. | Target `hermes acp` (`hermes-acp` where documented); tool-free mode must be verified. | Target ACP with explicit tested full mode; do not assume a mode name. | ACP callbacks only if gateway tools and plugins all obey host policy. | Same, with immediate denials; gate on daemon/session isolation and command enforcement. |
| OpenClaw | `openclaw`; official setup and gateway pairing. Readiness requires authenticated gateway connection, not merely a running binary. | `openclaw acp` bridge to its Gateway; probe tools-off support. | Explicit gateway-side policy for the selected agent/session; local bridge cwd alone grants no remote workspace mapping. | Require gateway enforcement plus routed execution approvals; ACP bridge existence is insufficient. | Require gateway-side no-prompt denial and verified root/rules. Otherwise unsupported. |
| ZeroClaw | `zeroclaw`; Rust agent runtime already used by PerkOS in containers (project context). Probe the executing container's binary/version, image provenance/install path, provider readiness and supported login/setup commands; no auth-file reads. Local probe details below. | Probe CLI help/schema for tool-free chat, noninteractive input, structured output and session isolation. ACP support is unknown; use a native reader only if a stable structured protocol is proven. | Probe explicit full-access controls and container workspace/host mapping; container execution alone proves no mode. | Probe complete tool mediation and approval request/reply transport; compile equivalent rules or evaluate them in the host. Unsupported until verified. | Probe no-prompt denial, command enforcement, mounts/network and child-tool coverage in the task container. Unsupported until verified. |
| opencode (seventh reference) | `opencode`; official installer and configured provider auth through CLI, not auth-file reads. Probe provider readiness separately from model listing. | Target `opencode acp`; negotiate installed major version. Tools-off chat requires proof. Native JSON/server integration remains an option if it preserves controls better. | Explicit session permission configuration, schema-probed. | ACP permission requests + equivalent command policy; reject inherited permissive rules. | Configure unmatched operations to deny and answer any residual requests immediately; verify before enabling. |

ZeroClaw probe on this computer, 2026-11-09: `command -v zeroclaw` found no executable; `/usr/local/bin/zeroclaw`, `/opt/homebrew/bin/zeroclaw` and `~/.cargo/bin/zeroclaw` were absent. Docker CLI is present at `/usr/local/bin/docker`, but `docker ps` could not connect to the daemon at `~/.docker/run/docker.sock`. No container CLI help/version or capabilities could therefore be inspected. This does not establish that ZeroClaw is uninstalled in PerkOS containers. Next probe: with the existing container runtime available, identify the PerkOS execution container, inspect `zeroclaw --version` and `zeroclaw --help` there, then probe only advertised subcommands and run the policy fixtures below. Install/auth commands, ACP, stream schema and all access modes remain unknown until those probes pass; do not invent flags or start a model call during discovery.

Claude stream mapping: text deltas → text, `tool_use`/`tool_result` → tool lifecycle, `permission_denials` → denial, `result` → terminal candidate. The approval comes from MCP, not stdout. The spike's later HTTP findings supersede its early proposal: wildcard `ask: ["*"]` did not mediate tools, and explicit ask rules win over native allow rules. The host must match commands itself. New tool names require coverage review.

Codex JSONL mapping: `item.started`/`item.completed` → tool lifecycle or assistant text, `turn.completed` → usage/terminal candidate, `turn.failed`/error → blocked. App-server mapping must use the installed schema, request IDs and its native terminal notifications; it is a separate reader, not JSONL event-name guessing. Grok shares some Messages shapes with Claude but must retain its own error, completion and capability tests.

ACP mapping: initialization/authentication → probe; session creation/loading → session; `session/update` text/tool notifications → text/tool events; `session/request_permission` → host policy then approval/deny; prompt stop result → terminal candidate; cancellation → cancelled result. Filesystem and terminal client requests, if enabled, use the same policy. Disabling client capabilities does not prove the agent has no internal tools.

External references checked for this design: [Hermes ACP and gateway behavior](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/acp.md), [Hermes installer](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/getting-started/quickstart.md), [OpenClaw ACP bridge](https://docs.openclaw.ai/cli/acp), and [opencode ACP documentation (V1)](https://opencode.ai/v1/docs/acp/). These confirm integration surfaces, not installed-version permission equivalence. OpenClaw's external-harness ACP backend and its own ACP bridge are distinct. Hermes documentation describes gateway-backed behavior; do not assume all releases use an isolated subprocess. Grok ACP remains a research lead from HARNESS.md, not a verified adapter capability.

## Computers, credentials and rollout

Probe binaries, versions, login and transport on the computer executing the task. Shared project settings and allowed commands synchronize across clones; executable paths, login state, approval endpoints and vendor session IDs remain computer-local. Associate each event with a run whose computer/project/task identity is persisted. Do not copy sessions or credentials between the three Macs. A remote gateway must explicitly identify its execution host and map the task worktree before work starts.

Use the person's unmodified vendor CLI and login. Never read, persist or forward subscription tokens, reuse another application's client identity, or route subscription credentials through the PerkOS model layer. Login links use the existing vendor-host allow list. Installation/update commands are shown as instructions or invoked through an explicit account action; a probe never installs, updates, logs in or makes a billable test call. Disconnect is PerkOS opt-out and does not log the person out of their CLI.

Implementation order: extract the existing Claude/Codex/Grok metadata and readers behind this contract; add structured results and capability gating; implement Codex app-server live approvals; then add a shared ACP transport and onboard the remaining agents one at a time. Preserve existing public APIs during migration. Existing Codex behavior remains recorded above as a gap, not silently certified by this design.

Before enabling each mode, record binary/version/platform/transport and pass fixtures for: tool-free chat; successful edit/build in the task root; allowed command and token-boundary mismatch; chained-command rejection; outside-root and symlink denial; inherited settings/MCP/subagent coverage; live allow/deny/timeout; board denial without hanging; parallel tools and approvals; denial followed by zero exit; partial frames and duplicate snapshots; crash/EOF; cancellation and late replies; revoked login; and resume under changed policy. Include a real installed-vendor smoke test because parsers alone cannot prove enforcement. Until these pass, expose the capability's reason as unsupported.

## Grok CLI 1.0.77 implementation probe (2026-11-09)

The native headless adapter uses `--single`, `--cwd`, `-m`,
`--output-format streaming-messages-json`, `--include-partial-messages`, and
`--rules` to preserve Grok's coding prompt. Full access maps to
`--permission-mode bypassPermissions`. Chat remains tool-free and one turn.

Ask first is refused before process launch. The installed permissions guide
(22), configuration guide (05), and config reference (26) provide no supported
permission-source isolation switch: permission rules merge, and the Claude
compatibility `rules` switch controls instruction directories, not permissions.
`grok inspect --json` reports 441 rules from `~/.claude/settings.json`, including
with `GROK_CLAUDE_RULES_ENABLED=false`, `GROK_CLAUDE_HOOKS_ENABLED=false`, and
`GROK_CLAUDE_MCPS_ENABLED=false`. Config overlays cannot set permission policy.
No Grok allow rules are emitted while this mode is gated; in particular Claude's
unsupported `MultiEdit` rule is never passed to Grok. Future Ask-first support
requires demonstrated source isolation and a Grok-specific tool allow list.

Headless refusals on stderr become a failed run with `Denied: command`, rather
than relying on Claude's permission_denials. CLI help and agent help were
checked locally. A scratch Full-access run with grok-4.7 reached the CLI but
failed before inference with FS_PERMISSION_DENIED creating its session under
this execution sandbox. Reviewer Ask-first repo/PR acceptance remains
unavailable until source isolation is supported and verified; this is the
explicit safe fallback, not a certified Ask-first implementation.

## Host GitHub MCP (Claude live Ask first)

Live Claude Ask-first turns in an attached GitHub worktree receive a separate
`perkos_github` HTTP MCP alongside approvals. Board tasks, tool-free chats and
Full access do not. Non-GitHub/detached worktrees continue without these tools.
The main process owns `gh api --hostname github.com --method GET` and the person's
GitHub login; the agent receives only a random per-run loopback capability via
`PERKOS_GITHUB_MCP_BEARER`. MCP config contains environment placeholders, not the
GitHub bearer (or, in this mode, the approval bearer).

`github_status`, `pr_status` and `pr_threads` take empty objects. The host stores
canonical folder, raw origin (including non-GitHub origins), repository, attached
branch, canonical git common directory and raw base per chat,
and checks them before and after reads, across turns. Task worktrees use the
host-recorded push repository and branch (and PR number when available); their
common directory comes from the project folder. A changed identity disables
GitHub tools with a visible notice while the chat continues. Clearing or changing
the chat folder deletes its pin; pins from other canonical folders are ignored.
Snapshots use the hardened git wrapper; git environment overrides, hooks and
fsmonitor are disabled. Snapshots use the C locale and `safe.bareRepository=explicit`, require the canonical folder to be the worktree root, and accept only its `.git` directory or gitfile target. Bare directories and repository subfolders are treated as no repository. Write/Edit paths containing a `.git` segment always
require the person, including the worktree gitlink file.

The main process runs gh from the OS temporary directory. Repository comparisons
ignore case. PR selection matches head repository/ref and recorded base (or
recorded PR number); remote base prefixes are stripped only for comparison.
Without a base or PR, the host snapshots the repository default branch. Missing
PRs return an explicit reason. Selection accepts PRs by the host login or OWNER/MEMBER/COLLABORATOR,
and refuses ambiguous candidates. Local commits need not be pushed: status
includes localSha, prHeadSha and headMatchesLocal; PR tools include
headMatchesLocal and still return review data. Identity drift, gh failures and oversized responses
produce distinct errors. gh projects fields and trusted authors with `--jq`
before its 16 MiB output buffer; section failures leave other sections readable. There are no write, merge or caller-selected repo tools.

The endpoint checks bearer, exact loopback Host and optional same-origin Origin.
Requests are bounded to 16 KiB. Returned text requires OWNER, MEMBER or
COLLABORATOR association, strips HTML comments and Unicode default-ignorable and bidi controls,
and escapes delimiters before the 12,000-character per-text cap. Thread sections
each have a 15,000-character serialized budget, retaining newest fetched items
first and shortening an item to fit before omitting older items. The JSON envelope remains valid, with `truncated` and
per-section omitted counts and `more` flags for full pages. PR titles have a 6,000-character cap; PR status also flags truncated title/body text. Items identify issue_comment, review (with state),
or review_comment (with path/line). Conversation comments fetch the oldest 100 (ascending ID), with `more` indicating a full page. Review comments request newest-created entries first; reviews are fetched in endpoint order. Within each output section, items are sorted by creation time descending, then ID descending. Reads cover one page of up to 100 entries of each
section, without claiming complete pagination or resolved-thread state.
Shutdown aborts in-flight host subprocesses and closes the endpoint.

Verification: `tests/github-mcp.test.ts` covers tool reads, identity drift,
author filtering, delimiter escape, authentication, Host/Origin and mode/config
isolation. `scripts/verify-github-mcp.ts` runs installed Claude with the same
adapter and environment path, denies any tool that reaches the approval prompt (read-only tools stay pre-allowed), fails on Bash, asserts all three transcript
tool names and checks process arguments, failing the script if `ps` cannot run.

GitHub startup stays silent for non-GitHub folders and first detached HEADs. A pin taken without a GitHub repository or branch uses the “GitHub tools are off: this chat started before the folder had a GitHub repo or branch. Clear the chat to turn them on.” notice if one later appears. Stopped or cleared startup shows no notice. When a pinned folder currently has no GitHub repo or attached branch, show “GitHub tools are off: this folder has no GitHub repo or branch right now.” without Clear advice. Task chats (`options.task` set) check these rows in order on every turn: (1) a failed project-folder git read, including a missing or non-git folder, shows the task mismatch notice; (2) a worktree common directory different from the project's shows the task mismatch notice; (3) no GitHub repo or attached branch in either startup snapshot shows the “right now” notice, including on a brand-new chat, keeps the pin, and lets tools return automatically; (4) a folder repo or branch different from the task destination shows the task mismatch notice; (5) a matching task destination with a saved pin differing in base, origin URL, common directory, or saved repo/branch shows the normal drift notice with “Clear the chat to turn them on.”, since Clear rebuilds the pin from the task; (6) everything matching starts the tools. The task mismatch notice is “GitHub tools are off: this folder no longer matches its task's GitHub repo and branch.” and never advises Clear. The normal drift notice is “GitHub tools are off: this folder's GitHub repo, branch or base changed since this chat started. Clear the chat to turn them on.” A worktree without `options.task` (no pushRepo) is refused silently if its project git read fails or its common directory differs from its project. Otherwise it follows normal-chat behavior: startup without a GitHub repo stays silent; once a GitHub pin is saved, a missing repo or branch shows the “right now” notice. A task chat whose saved pin has an empty repo or branch shows the “started before” notice once both startup snapshots have the task repo and branch. Host GitHub failures report “GitHub tools are off: GitHub could not be reached.” Failed git snapshots save no pin. Stop cancels startup reads; Clear and project-folder changes invalidate delayed pin writes. Only origin-prefixed recorded bases select a base; other values use the repository default branch.
