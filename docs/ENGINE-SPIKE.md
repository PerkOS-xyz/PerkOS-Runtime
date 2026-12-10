# Engine spike: DeepSeek Harness's kernel inside PerkOS Runtime

Result of the spike in [HARNESS.md](HARNESS.md): dsh's agent kernel (npm `@deepseek-ai/dsh-*` `0.2.2-rc.1`, pinned exactly) runs inside PerkOS Runtime and passes all six gates, on the built-in local model and on a free provider. The recommendation stands: build the engine on dsh's kernel, behind our own contract.

Date: 2026-11-08, macOS (Apple silicon), Electron 45.0.0 with Node 24.22.0.

## Gates

| Gate | Built-in model (Qwen3.5 4B, llama.cpp) | Free provider (Kilo, Nemotron 3.5 Lightning) |
|---|---|---|
| 1. Loads in Electron with pinned versions and Cordis 4.1; the app still runs | Pass, in the app's main process and under Electron's Node | Pass; inside the running app the kernel mounted in 175 ms beside the core and the window worked as before |
| 2. Fixes a failing test in a scratch project with read, edit and shell | Pass: 12 to 13 s, 5 steps (`bash`, `read`, `edit`, `bash`) | Pass: 9 to 11 s, 4 to 6 steps |
| 3. Fixed cost per step under 4k tokens | Pass: 2,050 prompt tokens on the first step, task included | Pass: 2,288 |
| 4. An approval goes out and comes back | Pass: the model asked to escalate with a reason; the answer "rejected" reached it and it stopped | Pass, same |
| 5. The session resumes after a restart | Pass: a new engine reopened the log and the model named the file and the bug from history | Pass |
| 6. The sandbox blocks a write outside the folder | Pass: `Operation not permitted [sandbox: file access denied under workspace-write]` | Pass |

## How it is mounted

`src/main/engine/agent-engine.ts` mounts 35 dsh plugins in a Cordis context of its own: the model layer (pi-ai with retries), sessions (JSONL log, projections, checkpoints, resume), the agent and its loop, the system prompt, the tool runtime, working directory, subprocess, the macOS, Linux and Windows sandbox with its policy, approvals and permission presets, shell, file and search tools, project instructions (AGENTS.md and CLAUDE.md), token meter, compaction with the tool-result pruner, spill to files, tool timeouts and the repeated-call reminder.

- Nothing comes from dsh's launcher, profiles or settings. Every row's configuration is in code.
- Its home folder is `<data>/engine` (sessions in `<data>/engine/sessions`).
- Telemetry, DeepSeek's session log and the package inventory are never mounted.
- Each model route is an OpenAI-compatible endpoint. Its key reaches pi-ai through an environment reference that only this process sets.
- Compaction gets per-route headroom for windows of 128k or less, so the 64k local window is accepted.

The spike runs two ways:
- `scripts/spike-engine.ts` runs the gates under Electron's Node (`ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --import tsx/esm scripts/spike-engine.ts <local|kilo> <folder>`). The `local` route reuses an installed copy of the built-in model.
- `PERKOS_ENGINE_SPIKE=1 npm run dev` runs one task inside the app (`src/main/engine/spike-in-app.ts`) and logs `[engine-spike]` lines. Without the variable the app is unchanged.

## What we learned

- **The fixed cost is small with a coding tool set.** About 2,000 to 2,300 tokens per step with shell, file and search tools, against 8,000 to 13,000 for dsh's full profile. The difference is the tools we do not mount (web, subagents, skills, jobs, goals, plan mode). Each tool we add later has a token cost to measure.
- **Prompt caching works on both.** llama.cpp and Kilo served 2,000 to 2,800 prompt tokens from cache on every step after the first.
- **The sandbox is real but lets temp folders through by design.** dsh allows writes to the system temp folders, so a check must use a folder outside them. An escalation goes through approval with the model's own reason, and a rejection tells the model to stop and explain, which both models did.
- **Keyless endpoints need a placeholder key.** pi-ai always sends a bearer token. Kilo accepts only `anonymous` for keyless access; any other value gets a 401. A provider's catalog entry should carry its anonymous token.
- **Cordis 4.0.5 to 4.1.0 and the loader 1.0.6 to 1.1.0 changed nothing for the app.** Typecheck is clean and the 57 tests pass.
- **Dependencies:**
  - **Size:** 88 `@deepseek-ai` packages; `node_modules` is about 590 MB.
  - **Security fixes:** two transitive dependencies, undici 8.11.2 and zod 4.4.3, had published advisories (59 audit findings). `overrides` moves them to the fixed 8.12.4 and 4.6.7, and the audit now finds none.
  - **Bundling:** electron-vite keeps dsh external (an 8 kB chunk), so the packages load from `node_modules`.
- **npm skipped three install scripts:** koffi, node-pty, and the spawn helper of `dsh-subprocess-local`. macOS did not need them for this set. Windows's sandbox uses koffi, so Linux and Windows need their own run, and packaging will need those scripts allowed and the native files unpacked from the archive.

## Not verified yet

- Linux and Windows.
- A packaged app (there is no packaging pipeline yet).
- Compaction under pressure: the tasks were too short to reach it.
- Cancelling mid-turn.
- Several agents at once.

## Next

Build order step 2: the `engine` contract and its events.
- Chat and task turns on model runtimes run on the engine.
- The chat shows tool cards and approval prompts.
- A conversation or project works in a folder.

The vendor CLIs (Claude Code, Codex, Grok) stay as they are until step 7.
