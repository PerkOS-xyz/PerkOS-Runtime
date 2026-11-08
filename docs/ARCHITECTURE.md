# PerkOS Runtime architecture

PerkOS Runtime is the PerkOS Agent desktop app: local-first, where a person creates agents (bots) and works with them. A bot runs on a runtime: a local model, the person's own agent CLI signed in with their own subscription, or their own Hermes or OpenClaw agent on this machine or another one. With a PerkOS subscription, bots can also run in PerkOS Cloud.

The repository was PerkOS-Bot until 2026-11-08; the earlier PerkOS Runtime is now PerkOS-Runtime-V1. The app keeps `productName: "PerkOS Bot"` in `package.json` because Electron names the data folder after it (`~/Library/Application Support/PerkOS Bot` on macOS); `PerkOS Runtime` is V1's data folder, so the two apps never share data.

How PerkOS Agent becomes a full agent harness (the loop, tools, permissions, sandbox, sessions, compaction and the person's own agents as delegates) is in [HARNESS.md](HARNESS.md).

## Principles

1. **Local first.** Everything works on the person's machine with no account. Bots, chats, tasks and settings live in the app's data folder. PerkOS Cloud is an optional plugin that a subscription turns on.
2. **Everything is a plugin.** The core is a small set of services on [Cordis](https://www.npmjs.com/package/@deepseek-ai/cordis) (the plugin framework behind DeepSeek Harness, MIT). Runtimes, integrations, the task board, panels and channels are plugins that register through reversible effects, so loading and unloading leaves nothing behind. Built-in plugins load first, then the person's plugins, then their configuration.
3. **A headless core.** The core runs in the Electron main process (Node). The window is a client: it talks to the core through one typed IPC contract and one event stream, so a web or remote client can use the same contract later.
4. **The vendor's own login.** Subscriptions are used through the vendor's official CLI or app server, signed in by the person: Claude Code, Codex, Grok, and later Muse. The app never reads, stores or forwards those tokens. Keys the app does store (Hermes, OpenClaw, PerkOS) go through Electron `safeStorage` (Keychain, DPAPI or libsecret).
5. **One event shape.** Every runtime turns its native stream into the same events (text delta, tool start and end, approval request, status, done, error), so the chat, the board and the transcript do not care where an answer came from, and the screen always names the source.

## Core services

| Service | Role |
|---|---|
| `orgs` | Businesses (organizations in PerkOS Cloud) and which one is open (`orgs.json`). The first start makes a default business. |
| `bots` | Bot definitions: name, colour, runtime, model, instructions. Each one belongs to a business (`orgId`); Sparky belongs to none and coordinates every business. Stored locally. |
| `runtimes` | Registry of bot runtimes. A runtime plugin registers `detect()`, `models()`, and `chat()` that yields the shared events. |
| `connections` | The providers a person can connect, offered by plugins, and the ones they connected (`connections.json`, no keys). Each provider checks itself before it is kept. Methods today: `none` and `key`; next `command` (run the vendor's login), `external` (the vendor CLI holds the login), `pairing` (OpenClaw device pairing), `account` (PerkOS). Kept apart from runtimes, as in OpenCode. |
| `engine` | Built. Agents that work in a folder with tools, on DeepSeek Harness's agent kernel (`src/main/engine/dsh.ts`). An agent's own chat gets a folder from the chat header (`folders.json`); its turns then run on the engine when its runtime can serve it (the built-in model and the free providers return an OpenAI-compatible route; the person's CLIs do not yet). Each conversation with a folder is one kernel session whose folder is its working directory and writable root, kept across restarts (`engine/conversations.json`, logs in `engine/sessions/`). Each chat with a folder has a reach (`access.json`): Ask first (the default: anything in the folder, and an approval before writing outside it) or Full access (any command on this computer, without asking). Turns stream tool calls and approvals to the window; the person answers an approval with Allow once, Allow for this chat (which switches the chat to Full access) or Refuse. A command that exits with an error or that the sandbox stopped shows as failed. Keys reach the model layer from memory, never from a file or the environment. See [HARNESS.md](HARNESS.md). |
| `terminals` | Built. Real terminals on this computer for the person, opened from an agent's chat (Terminal in the chat header) in its folder or the home folder. They run the person's own login shell through node-pty with no sandbox, because the person types in them; agents do not. Each ends when its panel closes or the app quits. |
| `usage` | Built. The tokens every turn takes, per agent, provider route and model (`usage/<YYYY-MM>.jsonl`), from the engine's model calls and from runtimes that report them (free providers, the built-in model, Ollama). Each agent can have a daily limit (Edit, Daily limit): a turn or a task is told at 80% and stopped at 100% until midnight. Settings, Usage shows today against each limit, the last seven days by agent and by model, and providers resting after they failed. Free providers that answer 429 or fail rest for the time they ask (or a minute), and an engine turn that fails before any answer moves to the next connected provider. Subscriptions through the person's CLIs count with the vendor, not here. |
| `chats` | Conversations, local (`chats/<chatId>.json`): each agent's own chat, keyed by the agent's id, and other conversations that name who answers and the context added to each speaker's instructions. In a shared conversation several agents speak: answers carry their author, and the first speaker can hand over to others. Turn events carry the agent and the conversation. |
| `projects` | Built. Each business's projects (`projects.json`) and every project's board (`tasks.json`): tasks with a column (Backlog, In progress, Review, Done, as PerkOS Cloud names them), a priority and an optional agent from the project's business or Sparky. |
| `work` | Built. Agents do their tasks: a started task goes to In progress, each agent works one task at a time on its own runtime (the same choice as chat), the work streams onto the card and waits in Review until the person approves it (Done) or sends it back with a note (the agent redoes it with the note and its last attempt). Sparky proposes tasks for the project's team as JSON; nothing is added until the person keeps them. Next: dependencies between tasks and Sparky reviewing work before the person. |
| `projectChat` | The chats beside a project's board, in the Projects tab. The project chat (`chats/project-<id>.json`) is shared by the whole team and coordinated by Sparky: Sparky answers every message with the board in view, then up to three teammates it hands over to with `@Name: question` (or that the person names with `@Name`) answer one after another, each with its own tasks in view and the conversation as a transcript. Each agent also has its own chat inside the project (`chats/project-<id>-<agentId>.json`) about its work there. Clicking an agent in the rail inside a project opens its chat beside the board. No one moves cards from a chat; new tasks still go through Plan with Sparky. All of a project's chats go with it. |
| `home` | What Home shows: where to pick up from any business, and the knowledge graph of everything on this computer with Sparky at its center (businesses, agents, projects, tasks, the work finished on them, the conversations kept, and the models). It also briefs Sparky in its own chat on every business, so Home's conversation can pick up a project or start one. |
| `secrets` | Keys encrypted with the system keychain through Electron `safeStorage` (`secrets.json`). Refuses to store a key when there is no keychain, such as Linux with the `basic_text` backend. Only the core reads keys. |
| `bridge` | The IPC contract and event stream the window uses. |

## Other devices

The person's phone or another computer opens the same app. The core's API is one table of named handlers (`src/main/api.ts`) with core events (`src/main/events.ts`); the window reaches it over IPC (`bridge.ts`) and other devices over a WebSocket (`remote.ts`). Remote access is off until the person turns it on in Settings, under Devices. It then serves the built window and the WebSocket on port 3170 to this computer's network and the person's Tailscale network only (loopback, private and link-local addresses, and 100.64.0.0/10); public addresses are refused. A device pairs once with a one-time six-digit code (ten minutes, five tries; the QR code carries it) and keeps a random token, of which only the hash is stored (`devices.json`); the person can unpair it. Remote devices use everything the window does except the folder picker and managing remote access, which stay on the computer. `perkos serve` (`npm run serve`, `src/server/index.ts`) runs the core with no window, for a Mac mini or a Linux box, keeps keys in an AES-GCM file box where there is no keychain, and prints the pairing code. Under 720 px the app is one column with the sections in a bar at the bottom. Connections survive bad networks: every core event carries a number, the computer keeps the last 4,000, and a device that drops reconnects by itself (growing pauses, at once when its network returns) naming the last one it saw, so it gets what it missed without reloading; when too much is gone it starts the page over. The computer ticks every 10 seconds and pings each socket, so a dead link is found within about 25 seconds on either side. A device's session (and the terminals it opened) outlives its connection for five minutes. Turns running now are kept as a snapshot (`live` service, `chats.live`), so a window that reloads or a device that connects mid-answer draws the text so far, the tools and any approval still waiting. Next: HTTPS through Tailscale Serve, linked computers (nodes) that delegate work to each other, and a PerkOS relay for push and reaching home from anywhere.

## Navigation

Compatible with PerkOS Cloud. The rail shows sections only, never single items: Home (global, above the business), then the open business's Projects and Agents, in the cloud's order; Settings sits with the person at the bottom. The top bar says where you are, as the cloud's does: the business, then the project or the agent, each a menu to go to a sibling or make a new one; Home reads "All businesses". Switching business keeps the section and leaves the other business's project or agent behind. A click means one thing everywhere; inside a project, the chips beside the board pick the project chat or an agent. Home is two halves: Sparky on the left, to pick up a project, start one or just ask; the knowledge graph on the right.

## Runtime plugins (planned order)

| Plugin | Runtime | Connects through |
|---|---|---|
| `runtime-ollama` | Local models through Ollama (`127.0.0.1:11434`), detected and started when present, with a recommended model to pull | none |
| `runtime-subscriptions` | Built. The person's own CLIs, signed in by them: Claude Code (`claude -p`, stream-json, no tools, no MCP, no saved session), Codex (`codex exec --json`, read-only sandbox) and Grok (`grok --single`, no tools). Sign-in state comes from each vendor's status command (`claude auth status`, `codex login status`, `grok models`); signing in runs the vendor's login, and the card shows the sign-in page and code it prints (Grok's device code), opening that page only on the vendor's own hosts. Disconnect keeps the person signed in to the CLI but stops agents from using it (`subscriptions.json`); Sign out runs the vendor's logout; when a vendor refuses an old CLI, the card offers the vendor's update. The CLIs run in an empty `workspace` folder and get the conversation as a transcript on stdin. Next: Codex app server and Grok ACP for tools and long sessions | external |
| `runtime-muse` | Meta Muse subscription | to be researched |
| `runtime-hermes` | Local: `hermes gateway attach` ticket + `hermes-gateway-v1` WebSocket. Remote: `hermes serve` with a session token over Tailscale or an SSH tunnel | key / account |
| `runtime-openclaw` | Gateway WebSocket RPC (`@openclaw/gateway-client`), local or `wss://` remote with device pairing | key + pairing |
| `runtime-free` | Free cloud models with no Docker, from FreeLLMAPI's catalog (MIT): Kilo Gateway with no key, and Groq, Cerebras, Google AI Studio, Mistral and OpenRouter (free models only) with a free key. A key is checked with `GET /models` before it is kept. A turn moves to the next connected provider when one is busy or refuses before any text. Built. Next: connect to a FreeLLMAPI the person already runs | key / none |
| `cloud-perkos` | PerkOS Cloud agents, PerkOS LLM and task sync with the PerkOS board (`mcp.perkos.xyz`), for subscribers | account |

## Other planned plugins

- `knowledge`: a local Obsidian with encryption and a local database, so local bots get better context. Notes are Markdown with frontmatter, `[[links]]`, backlinks and tags, edited inside the app, with scopes for the person, each project and each bot: the day's journal of who said what, remembered facts (editable), and notes shared by all bots. Everything lives in one encrypted SQLite database (SQLCipher-compatible, key held in `safeStorage`), because encrypting notes alone would leave the search index in plain text. The database holds FTS5 for BM25 and local vectors (embeddings from Ollama when present, or a small local model such as all-MiniLM-L6-v2, as PerkOS Floor used). A context engine builds each turn's context from search hits, backlinks, the recent journal and pinned facts, within the model's token budget. Import from and export to a plain Obsidian vault on request. Ported ideas from PerkOS Floor (`kb.ts`, Markdown vault and hybrid search) and Runtime (`packages/vault`, encrypted notes by scope).
- `knowledge-graph`: a curated map of bots, projects, tasks, decisions, sources and notes, with edges such as mentions, worked on and used. Built without a model, from note frontmatter and turn and task records, as Floor's `/api/kb/graph` did; shown as a Map view.
- `voice`: continuous voice with Sparky, as PerkOS Runtime does: speech to text and text to speech on this computer first, or the vendor's voice (for example xAI with the person's subscription).
- `avatars`: bots use the PerkOS App avatar system for Sparky and the other agents, so a bot looks the same in PerkOS Agent, PerkOS App and PerkOS Cloud.

## Tasks

The local board is the default. A task has one owner bot, as in OpenBot's channels, and can be reassigned. Statuses follow the PerkOS board (Backlog, In progress, Review, Done) so the PerkOS Cloud plugin can sync a project both ways. The PerkOS planner (Sparky), the dispatcher and the web board stay in PerkOS Cloud; the local app works without them.

## Licensing notes

- Cordis, OpenCode and Hermes are MIT: ideas and code can be reused with their notices.
- OpenBot by nightly-labs is PolyForm Noncommercial since v0.1.12: ideas only, no code.
- Claude Pro or Max and Gemini consumer logins must never be handled by the app. Claude Code is only ever the person's own unmodified binary.

## Repository layout

```
src/main/        Electron main process: window, core context, built-in plugins
  core/          Cordis context, services and the shared event types
  plugins/       Built-in plugins (one folder each)
src/preload/     The typed bridge exposed to the window
src/renderer/    The window (React)
docs/            Design notes
```
