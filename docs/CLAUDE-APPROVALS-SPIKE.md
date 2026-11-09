# Claude Code live approvals, as a host would do them

A spike on the installed `claude` CLI (2.1.126). The goal was to find how a
host answers permission prompts in print mode, so PerkOS can show its own
approval card instead of handing Claude Code a static allowed list. The
runnable spike is `scripts/spike-claude-approvals.ts`; this note is what the
real experiments showed.

## What the flag is actually called

There is no `--permission-prompts host` in this CLI. The host hook is
`--permission-prompt-tool <name>`: it names an MCP tool that Claude Code
calls instead of showing an interactive prompt. The CLI accepts the flag
silently even when nothing matches, so the only way to find out it is wired
right is to run a turn that would otherwise need permission.

The second surprise: `-p` (print) mode auto-allows tool use that would
normally ask, unless the tool is explicitly marked "ask" in the settings
Claude reads. With `--permission-mode acceptEdits` and no other settings,
Bash `date` runs with no prompt and the MCP tool is never called. To force
the prompt, pass `--settings '{"permissions":{"ask":["Bash"]}}'` (or `["*"]`
for every tool). Then Claude Code calls the permission tool before the Bash
runs.

## What the host runs

```
claude -p
  --input-format stream-json --output-format stream-json --verbose
  --strict-mcp-config --no-session-persistence
  --permission-mode default
  --settings '{"permissions":{"ask":["Bash"],"deny":[]}}'
  --mcp-config '{"mcpServers":{"approvals":{"type":"stdio","command":"…","args":["…","mcp","allow"]}}}'
  --permission-prompt-tool mcp__approvals__approval_prompt
```

The host spawns Claude Code with those flags and, through `--mcp-config`,
also spawns a tiny MCP stdio server the host owns. The MCP server is where
Claude Code's permission questions arrive and where the host writes back the
answer. The MCP server runs as a grandchild of the host; the two can share
state through a file, a Unix socket or a Node fork — in the spike they just
share a path on disk for the log.

## The user message, on stdin

One line of JSON per message, newline-terminated:

```json
{"type":"user","message":{"role":"user","content":"Please run the shell command `date` with the Bash tool and tell me what it printed. Do nothing else."}}
```

`content` can also be an array of content blocks (`type: text` / `tool_result`),
same shape as Anthropic's Messages API. Close stdin when done; `-p` ends when
the turn ends.

## What Claude Code prints on stdout

One JSON line per event, same shape as the Messages stream vendors.ts
already reads. For the `date` turn with approval, the useful ones are:

* `{"type":"system","subtype":"init",…,"mcp_servers":[{"name":"approvals","status":"connected"}],"permissionMode":"default"}` — the MCP server is up before the first model call.
* `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_…","name":"Bash","input":{"command":"date","description":"…"}}]}}` — the model wants to use Bash. Claude has not run it yet; the permission call is about to go out.
* `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_…","is_error":false,"content":"Sun Nov  8 18:26:09 EST 2026"}]}}` — the tool ran (allow).
* `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_…","is_error":true,"content":"spike: denied by the host"}]}}` — the host denied it.
* `{"type":"result","subtype":"success","is_error":false,"result":"…","permission_denials":[{"tool_name":"Bash","tool_use_id":"toolu_…","tool_input":{…}}]}` — the end of the turn. On deny, `permission_denials` lists what the host refused.

## What the MCP server sees and writes

Plain MCP JSON-RPC 2.0 over stdio. For a turn that uses one Bash call the
server sees three messages and answers three (nothing has to be answered for
`notifications/initialized`):

```json
{"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"roots":{},"elicitation":{}},"clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.126"}},"jsonrpc":"2.0","id":0}
{"method":"notifications/initialized","jsonrpc":"2.0"}
{"method":"tools/list","jsonrpc":"2.0","id":1}
{"method":"tools/call","params":{"name":"approval_prompt","arguments":{"tool_name":"Bash","input":{"command":"date","description":"Print current date and time"},"tool_use_id":"toolu_01UUBShv4qdJjunCyTmdVvPM"},"_meta":{"claudecode/toolUseId":"toolu_01UUBShv4qdJjunCyTmdVvPM","progressToken":2}},"jsonrpc":"2.0","id":2}
```

The server must expose one tool whose name matches `--permission-prompt-tool`
without the `mcp__<server>__` prefix (here, `approval_prompt`). The call
carries three fields: `tool_name`, `input`, `tool_use_id`. The answer is a
normal MCP tool result whose single text block is a JSON string:

Allow (with the input unchanged, or edited):

```json
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"behavior\":\"allow\",\"updatedInput\":{\"command\":\"date\",\"description\":\"Print current date and time\"}}"}]}}
```

Deny:

```json
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"behavior\":\"deny\",\"message\":\"spike: denied by the host\"}"}]}}
```

`updatedInput` is required on allow (pass `input` through unchanged if the
host has nothing to change). The `message` on deny reaches the model as the
tool's error text, so it can read it and stop.

## What happens on allow

The host writes `behavior: "allow"`. Claude Code runs Bash itself (the
`date` really runs on the computer, in the cwd the host passed). A
`tool_result` with `is_error: false` arrives on the host's stdout with the
command's output. The model then writes one or more `text` blocks, the turn
ends with `result.subtype: "success"`, and `permission_denials` is empty.

## What happens on deny

The host writes `behavior: "deny"`. Bash is never run. A `tool_result` with
`is_error: true` arrives on the host's stdout, with the host's `message` as
its content. Right after, the MCP server receives a
`notifications/cancelled` with `params.reason: "sibling_error"` and the
rejected request id (cleanup from Claude Code; no answer needed). The model
reads the error, writes one or two sentences explaining it stopped, and the
turn ends with `result.subtype: "success"`, `is_error: false`, and
`permission_denials` listing the refused call. The turn itself is not
counted as a failure; the denial is first-class signal.

## Edge cases the experiments showed

* **Several tools in one turn.** Each `tool_use` arrives on stdout with its
  own id; each turns into a separate `tools/call` on the MCP side, with a
  different JSON-RPC `id` and `tool_use_id`. Models often batch (parallel
  tool use), so the host has to be ready for several `tools/call` arriving
  back-to-back. It can answer them in any order; `id` is what matches them
  up. Mixing allow and deny for one batch is fine.
* **Nobody answers.** If the MCP server does not reply, Claude Code waits.
  It does not time the request out on its own (at least in `-p` mode: the
  test run kept the process open indefinitely). The host must enforce its
  own timeout: if the person does not answer in time, write a deny with a
  message such as "no one is watching this chat", and the model will stop.
* **Host timeout.** The same shape as deny works: answering with
  `{"behavior":"deny","message":"…"}` the moment the timeout fires ends the
  turn cleanly. Killing the MCP server mid-turn would make Claude Code
  error out ("MCP tool not found" if before the first call, or a stalled
  turn after); do not do it.
* **Tools not in `ask`.** With `--settings '{"permissions":{"ask":["Bash"]}}'`
  only Bash goes through the host. Everything else uses Claude Code's own
  rules. For PerkOS's Ask-first reach the simplest setting is to put the
  Bash patterns we want pre-allowed in `permissions.allow` and the ones we
  want to ask about (any other Bash, writes outside the folder) in `ask`.
  The current `CLAUDE_ASK_TOOLS` list maps one-to-one onto `permissions.allow`.
* **Setting file path is not needed.** `--settings` takes the JSON directly,
  so the host does not write a sidecar file.
* **MCP stderr is hidden.** Claude Code does not forward the MCP server's
  stderr to its own stderr. Any logging the host wants to see has to go
  through a file or a socket; the spike logs to a path passed in
  `SPIKE_MCP_LOG`.

## Wiring this into PerkOS

The pieces this touches are all the ones the engine already uses for its
own approvals; the work is making Claude Code reach them.

1. **`Vendor.agent` in `src/main/plugins/runtime-subscriptions/vendors.ts`.**
   Today it returns `args` and a `stdin` prompt. Keep the args, but:
   * Drop `--permission-mode acceptEdits --permission-prompts none --allowedTools …` (Claude Code has no `--permission-prompts`; the current CLI silently accepted the old flag only because it was unknown).
   * Add `--permission-mode default` and `--settings` with
     `permissions.allow` = today's `CLAUDE_ASK_TOOLS` list (so build/test/inspect commands run with no prompt) and `permissions.ask` = `["*"]` (anything else asks the host).
   * Add `--mcp-config` with one `stdio` entry pointing at a small Node
     script the plugin ships (`claude-approvals-server.ts`), and
     `--permission-prompt-tool mcp__perkos__approval_prompt`.
   * In Full access keep `--permission-mode bypassPermissions`: no host
     call, matching Codex's `--dangerously-bypass-approvals-and-sandbox`.
   Replace the `stdin: prompt` with `stdin: JSON.stringify(userMessage) + "\n"` once we move to stream-json input; this spike confirms the shape.

2. **The approvals MCP server.** A ~60-line Node file the plugin spawns.
   Reads JSON-RPC from stdin, exposes one tool, and for each `tools/call`
   writes an approval request onto a Unix-domain-socket (path passed as an
   env var the plugin fills in) the plugin listens on. The socket is the
   bridge back into the main process; the MCP server itself has no state.
   One socket per Claude Code run, cleaned up when the turn ends.

3. **The stream reader.** The vendors.ts `read` function already handles
   `assistant`/`user`/`result` lines. Three changes:
   * On `type: "result"`, read `permission_denials` and mark the matching
     `ToolView` as `failed` with a short title ("denied"), so the chat
     shows a refused step the same way a failed Bash does.
   * Keep the current `tool_use`/`tool_result` handling for the allow path;
     nothing changes there.
   * The host's own approval question does not come through Claude Code's
     stdout — it arrives on the socket from the MCP server. The runtime
     plugin fuses the two streams into one `AsyncIterable<RuntimeChunk>`.

4. **A new `RuntimeChunk` type.** `RuntimeChunk` in `src/main/core/runtime.ts`
   only has `text`, `status`, `usage`, `tool`. Add
   `{ type: 'approval'; approval: ApprovalView; answer: (allow: boolean) => void }`
   (the function captures the socket request the MCP server is waiting on).
   The runtime plugin emits this chunk when the socket receives a
   `tools/call`. It is the one chunk type that carries a closure, as the
   engine's own `ask()` already does with its `waiting` map (`engine.ts:200`).

5. **Routing to the window and back.** The engine wrapper that drives
   `runtime.chat()` already turns engine approvals into `turn/approval`
   events and listens for `engine.answer(approvalId, allow)` from the API
   (`core/engine.ts:193-223`). Do the same for runtime approvals: on an
   `approval` chunk, register the `answer` closure under a new id, push a
   `turn/approval` event with the matching `ApprovalView`, and when the
   window calls `approvals.answer(id, allow)` through the existing API,
   call the closure. The existing `ApprovalView` fields (`id`, `tool`,
   `reason`, `state`) are enough — `reason` can carry a one-line summary
   of the Bash command the same way `describeTool` already formats tool
   titles.

6. **"Allow for this chat".** Today this switches the whole chat to Full
   access. The simplest thing: when the person picks it, cancel the current
   Claude Code turn and start the next one with `bypassPermissions`. A
   later step could keep the same process and mutate `permissions.allow`
   through MCP (Claude Code supports `permissions/update` via settings
   patches), but the restart path is enough for the first release.

7. **Nothing changes for Codex.** Codex still has no live approvals in print
   mode; the plan to add the app server stays as it is.

The spike, running outside the repo, confirms this plan works today with
the installed `claude`. The only new things to write are the MCP server
script, the socket bridge, the one new `RuntimeChunk`, and the changes to
`Vendor.agent` and its `read`.

## Second round: HTTP MCP, served from the app

The plan above sketched an MCP stdio script. On revisiting, the MCP endpoint
can be served from the app itself over HTTP on 127.0.0.1, with no extra
script to ship. Claude Code's `--mcp-config` accepts a `{"type":"http","url":…,
"headers":…}` entry, so the app opens a loopback port and the random port
plus a bearer token in the header are all the plumbing needed.

### What the HTTP transport looks like on the wire

Claude Code's HTTP MCP client sends plain JSON-RPC in the POST body and
reads a JSON-RPC response from the body of the 200. The three real requests
for one Bash turn (`date`) are the same as the stdio ones:

```
POST /mcp → initialize
POST /mcp → notifications/initialized   (answered with 202)
POST /mcp → tools/list
POST /mcp → tools/call                  (the approval_prompt call)
```

On deny, Claude Code also POSTs `notifications/cancelled` after it reads the
`tool_result` with `is_error: true` (same cleanup as the stdio side; no
answer needed).

### Permission settings that actually fire the host

The first round's doc said `permissions.ask: ["*"]` would catch every tool.
Empirically it does not: `"*"` is treated as no match, and `-p` mode then
auto-allows the tool, so the MCP endpoint is never called. Two things that
*do* fire the host:

* `permissions.ask: ["Bash"]` catches every Bash call. But it wins over
  `permissions.allow: ["Bash(ls:*)"]`: `ls` also asks. So the app's old
  `CLAUDE_ASK_TOOLS` list cannot be used as `allow` here.
* `permissions.ask: ["Bash(date:*)"]` catches only `date`, and
  `permissions.allow: ["Bash(ls:*)"]` runs `ls` free.

The usable shape is to let the app do the pattern matching. Safe read-only
tools stay on `permissions.allow` so the CLI runs them free, and every
write or command is on `permissions.ask`, which routes to the host. The
host matches the tool input against the shared allow list and answers
`allow` without asking the person, or shows the approval card. The app
settings that end up on Claude Code's command line are:

```
--permission-mode default
--settings '{"permissions":{"allow":["Read(./**)","Glob","Grep","LS","TodoWrite"],
                             "ask":["Bash","Write","Edit","MultiEdit","NotebookEdit","WebFetch","WebSearch","Task"]}}'
--mcp-config '{"mcpServers":{"perkos":{"type":"http","url":"http://127.0.0.1:<port>/mcp","headers":{"authorization":"Bearer <token>"}}}}'
--permission-prompt-tool mcp__perkos__approval_prompt
```

Board tasks keep the earlier `--permission-mode dontAsk` with the full
`CLAUDE_ASK_TOOLS` list in `allow`, since nobody is on the task to answer.

### What the implementation in the repo looks like

Everything new lives in `src/main/plugins/runtime-subscriptions/`:

* `approvals.ts` serves the HTTP MCP endpoint. One endpoint per Claude Code
  turn: random port on 127.0.0.1, random bearer token in the
  `Authorization` header, closed when the turn ends. A tool call nobody
  answers in ten minutes is denied with a short message the model reads.
* `vendors.ts` (`claudePermissionArgs`, `matchesAllow`) carry the two
  permission shapes (live and background) and the host-side matcher. The
  matcher knows the `./**` form for file tools and the `cmd:*` form for
  Bash.
* `index.ts` starts the endpoint when the workspace says `live: true`
  (Claude Code only), then multiplexes the CLI's stdout and the endpoint's
  callbacks onto one `AsyncIterable<RuntimeChunk>`. A tool call outside the
  host's allow list becomes an `approval` chunk; the person's answer lands
  on the closure the chunk carries. An abort on the turn's signal
  withdraws every pending approval.

The one new `RuntimeChunk` is `{ type: 'approval'; approval: ApprovalView;
answer?: (allow: boolean) => void }`. The closure is set when the approval
is first asked; it is absent on the settled chunks (`allowed`, `refused`,
`withdrawn`). `src/main/core/chats.ts` routes the closure through its own
`pendingApprovals` map, so `chats.answer(approvalId, allow)` reaches either
the engine or the runtime without the window knowing which.

### Real runs against the installed `claude`

The three cases on `claude` 2.1.126, each in a fresh temporary folder
outside the repository (`scripts/verify-claude-approvals.ts`). The host is
the real `approvals.ts` and `matchesAllow` from the app.

1. **A command on the allow list** (the prompt asks for `ls`). The host
   matches `Bash(ls:*)` on its own and answers `allow` with no card. The
   CLI runs `ls` and the result arrives as a normal `tool_result`
   (`is_error: false`).
2. **A command outside the allow list, person allows** (`date`). The host
   does not match; the person sees the card and allows. Claude Code runs
   `date`, the `tool_result` arrives with `is_error: false`, and the final
   `result` carries `permission_denials: []`.
3. **A command outside the allow list, person refuses** (`date`). The host
   returns `{behavior:"deny","message":"…"}`. Claude Code writes a
   `tool_result` with `is_error: true` and the host's message, cleans up
   with `notifications/cancelled`, and the final `result` carries
   `permission_denials` with one entry. The tool shows as failed in the
   chat with the host's message as its output.

### What is still worth testing in person

* **Several tool uses per turn.** The server handles them one request per
  POST, but the app's queue has not been stressed with a real multi-tool
  turn yet.
* **Allow for this chat.** Today this stops the current turn and starts
  the next one in `bypassPermissions`; keeping the same `claude` process
  open through a settings patch is a later step.
