# PerkOS Runtime as a harness

PerkOS Runtime should be a real agent harness: an agent that works in the person's folders with tools, permissions, memory and other agents, on any model they have, from a small model on their own computer to their own Claude Code or Codex. This note says where the app is today, what a harness needs, what to take from DeepSeek Harness (dsh) and opencode, where PerkOS Runtime goes beyond both, and the order to build it in.

Sources: dsh at `PerkOS-Harness` (HEAD `d2181008ec`, npm `0.2.2-rc.1`) and opencode at `Tools/opencode` (2.2.5, HEAD `188eee3`, the v2 rewrite on Effect 4), both MIT and both read in full on 2026-11-07.

## Where the app is today

The app is a multi-model chat with a task board, not a harness yet.

- A runtime streams text only: `RuntimeChunk` is `text` or `status` (`src/main/core/runtime.ts`). No runtime sends `tools`, so there is no agent loop, no tool, no approval and no file access.
- Conversations are JSON arrays of messages (`chats/<id>.json`), cut to the last 40. Nothing is compacted, resumed or forked.
- The person's CLIs run with tools off (`claude -p --tools ""`, `codex exec` read-only, `grok --single --tools ""`) in an empty folder.
- Task work (`work.ts`) is one model answer per task, written onto the card.

What is already right: Cordis plugins (the same framework as dsh), local models (built-in llama.cpp, Ollama), free providers with failover, the person's own subscriptions through their own CLIs, Node 24.22 inside Electron 45, the board, Sparky as coordinator, and one event stream to the window.

## What a real harness has

| Capability | dsh | opencode | PerkOS Runtime |
|---|---|---|---|
| Agent loop: steps until no tool calls, tools in parallel, cancel keeps the partial answer, crash closes open calls | Yes (`ReactLoopAgent`), steer and follow-up, no step cap | Yes, eager parallel tools, step cap, output-limit continuation | Take dsh's loop, add a step cap and doom-loop detection |
| Coding tools: read, write, edit, apply_patch, shell with background jobs, glob, grep, web fetch and search, todo, ask, skill | Yes; web search is DeepSeek only | Yes; several search providers | Both sets; search through the person's own provider or a free one |
| Edit that fails safely | Exact match, read-before-edit and stale-version guard | Exact, then typographic, then trailing-space match, with "closest lines" on a miss | dsh's guard plus opencode's matcher and miss hint |
| Permissions | Allow, deny or ask, once only; no stored rules | Rules (last match wins, deny first), once, always or reject with a message; each shell sub-command checked | opencode's rules on dsh's approval pipeline |
| Sandbox | File sandbox on all three systems (Seatbelt, bwrap or Landlock, restricted token) | None | dsh's, workspace-write by default |
| Sessions | Append-only JSONL, resume, fork | Event-sourced SQLite, revert | dsh's log |
| Undo | No | Shadow git snapshot per step, revert per file | opencode's design |
| Context | AGENTS.md and CLAUDE.md, skills catalog, cache-first prompt | AGENTS.md, skills, per-model-family prompts, cache breakpoints | Both, plus local knowledge |
| Compaction | Structured checkpoint that reuses the provider cache, old tool output pruned, large output spilled to a file | Structured incremental summary, 15k verbatim tail, precomputed while the cache is warm | dsh's, with limits set for 32k to 64k local windows |
| Model layer | pi-ai: OpenAI, Anthropic, Google, Mistral, Bedrock, custom OpenAI-compatible routes | Own adapters, models.dev catalog, Ollama and LM Studio discovery, retry schedule, tool-input repair | dsh's layer plus opencode's retries and repair |
| Models without tool calling | Not handled | Not handled | Handled (see below) |
| Subagents | In-process spawn and fork; Claude Code, Codex and ACP agents return only a final answer | Child sessions, background runs | In-process, and vendor agents that stream |
| Teams | Shared task board, experimental | No | The PerkOS board, with a review gate and Sparky |
| Headless | SDK over stdio and ACP | HTTP server, SDK, ACP | ACP, so PerkOS Cloud and a CLI drive the same engine |

## Where PerkOS Runtime goes beyond both

1. **Small local models do real work.** Neither harness handles models without native tool calling, and dsh sends about 8k to 13k tokens of tool schemas every step. PerkOS Runtime gets a slim tool profile for small windows, a text tool-call fallback (the model writes a tool call as a fenced block and the engine parses it), opencode's tool-input repair, and compaction limits that fit a 64k window.
2. **The person's own agents become teammates.** Claude Code, Codex, Grok, Hermes and OpenClaw run as delegates with their tools on, in the task's folder, and stream back into the same events, always through the person's own CLI and login. dsh's delegates return only a final answer.
3. **Rules the person sets once.** "Always allow `npm test` in this project" is kept, per project and per agent, and any shell command is checked part by part.
4. **Memory.** The local knowledge base (encrypted notes and the graph) feeds each turn's context. Neither harness has long-term memory.
5. **Board-native teamwork.** A task runs on the engine in its own git worktree, waits in Review, and Sparky coordinates. Undo works per step and per task.
6. **Measured, not claimed.** A local eval suite runs the same coding tasks on every model the person has (built-in, Ollama, free providers, their subscriptions) and reports pass rate, steps, tokens and time, so the app can pick the right model for a task.

## Architecture

```
            window (React)  ── one IPC contract and event stream ──
                                     │
   ┌─────────────────────────── engine service ───────────────────────────┐
   │  sessions · loop · tools · permissions · sandbox · compaction · undo  │
   │  context: AGENTS.md, skills, knowledge, project and task brief        │
   └───────────────┬──────────────────────────────────────┬───────────────┘
                   │ model adapters                        │ delegates
   built-in llama.cpp · Ollama · free providers ·          Claude Code · Codex · Grok ·
   PerkOS LLM · the person's own keys                      Hermes · OpenClaw · opencode
```

- **Model runtimes become model adapters.** The built-in model, Ollama and the free providers already speak OpenAI chat completions; they now send tools and stream tool calls. Failover across free providers stays.
- **CLI runtimes become delegates.** Each one runs its own loop; the engine maps its stream into the shared events (ACP where the vendor offers it, Codex's app server, Claude Code's stream-json).
- **Chat, project chat and task work all run on the engine.** A conversation can attach a folder; a project has one; a task gets a worktree of it.
- **New events** to the window: `turn/reasoning`, `turn/tool` (start, progress, end), `turn/approval` (request and answer), `turn/usage`, `turn/step`.

## The engine: embed dsh's kernel, behind our own contract

**Recommendation.** Embed dsh's kernel in the main process, pinned to exact versions, behind a small PerkOS `engine` contract, and add PerkOS plugins on top for what dsh lacks. If the spike below fails its gate, build our own kernel on the same contract by porting opencode's pure TypeScript pieces.

Why dsh's kernel:
- It is already Cordis. dsh's own test kit mounts the loop, sessions, tools and model layer with plain `ctx.plugin`, which is how PerkOS Runtime mounts its services (`src/main/core/app.ts`).
- Every `@deepseek-ai/dsh-*` package is public on npm, ESM, and needs Node 24.9 or later; Electron 45 has 24.22.
- The hard parts are done and tested: crash-safe turns, the session log, compaction that keeps the provider cache, spill, and the sandbox on macOS, Linux and Windows.

What it costs:
- About 82 packages before 1.0. The `latest` tag on npm is stale, so versions are pinned exactly and bumped together.
- Cordis moves from 4.0.5 to 4.1 (a peer dependency of the packages).
- Native pieces: `node-pty`, `koffi` and ripgrep. They need unpacking from the app archive when the app is packaged.

What PerkOS adds on top (each a plugin):
- Permission rules with allow-always, as a `tools/pre-execute` listener, using opencode's rule format and shell scanner.
- opencode's edit matcher and miss hint, its patch parser for GPT-family models, its retry schedule, overflow detection and tool-input repair.
- The text tool-call fallback and the slim profile for local models.
- Step cap and doom-loop detection.
- A web search provider that is not DeepSeek's.
- Delegates that stream, and the board, knowledge and Sparky as tools.

Not taken from dsh: its telemetry plugins (never mounted), its DeepSeek web search and account sign-in, and the self-modifying `extensions` package.

## Spike (gate before anything else)

On a throwaway branch, mount dsh's kernel inside PerkOS Runtime and pass all of these:
1. It loads in the Electron main process (or a `utilityProcess`) with pinned versions and Cordis 4.1, and the existing app still runs.
2. One turn with read, edit and shell on the built-in Qwen3.5 4B and on a free provider (Kilo, no key) finishes a small coding task in a scratch folder.
3. With a slim tool profile, the fixed cost per step is under 4k tokens.
4. An approval goes to the window and back.
5. The session resumes after the app restarts.
6. A file write outside the folder is blocked by the sandbox on macOS.

If any of 1 to 3 fails, we build our own kernel instead and keep the plan below.

Result (2026-11-08): all six gates pass on the built-in model and on a free provider; see [ENGINE-SPIKE.md](ENGINE-SPIKE.md).

## Build order (one pull request each)

1. **Spike** (above), with a short written result.
2. **Engine contract and events.** The `engine` service, the new turn events, tool cards and approval prompts in the chat, and a folder a conversation can work in. Built (2026-11-08) for an agent's own chat; project chats and task work move in later steps.
3. **Coding tools, permissions and sandbox.** read, write, edit, apply_patch, shell, glob, grep; rules with allow-always; workspace-write sandbox by default. Started (2026-11-08): reach per chat (Ask first or Full access), Allow for this chat on approvals, and a terminal for the person in each agent's chat; stored rules per command are next.
4. **Sessions and undo.** The session log replaces `chats/*.json` for engine turns; resume, fork, and undo per step.
5. **Context and compaction.** AGENTS.md and CLAUDE.md, skills, spill, compaction with limits per model, prompts per model family.
6. **Local models that work.** Slim profile, text tool-call fallback, tool-input repair, and the eval suite on the built-in model and the free providers.
7. **Agents together.** The subagent tool; Claude Code, Codex and Grok as streaming delegates with their tools on; task work on the engine in a worktree per task, through Review.
8. **Tools beyond code.** MCP servers, web search, the board and local knowledge as tools.
9. **Headless.** An ACP server, so PerkOS Cloud and a command line can drive the same engine.

## Rules that do not change

- Subscriptions are used only through the vendor's own CLI, signed in by the person. The app never reads, stores or forwards their tokens, never reads `~/.claude/.credentials.json`, and never reuses another app's client id.
- Keys go through `safeStorage` and never through a chat or a model.
- Code ported from opencode or dsh keeps its MIT notice.
