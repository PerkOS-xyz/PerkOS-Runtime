# PerkOS Runtime

The PerkOS Runtime desktop app: a local-first home for your agents. Run local models through Ollama, bring the agents you already pay for (Claude Code, Codex, Grok), connect your own Hermes or OpenClaw, and give your bots tasks. With a PerkOS subscription, bots can also run in PerkOS Cloud.

Open **Documentation** from Runtime’s user menu, or read the [Runtime user guide](docs/USER-GUIDE.md).

Everything is a plugin. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Develop

Requirements: Node 24 and npm.

```sh
npm install
npm run dev
```

Source checkouts with automatic updates enabled batch new versions for 60 minutes. Set `"batchMinutes": 30` (or your preferred interval) in `auto-update.json` in the app's data directory and restart the app to change the interval. **Update now** starts an update outside the automatic schedule.

New source update watchdogs keep the previous build until the expected commit starts the desktop under the matching data profile. The app is confirmed after its database starts and the built window loads. An accepted Quit after the desktop starts also confirms the update, including a Quit between watchdog checks. An update installed on Quit still waits for the next launch. The first update from a build without this Quit confirmation uses that build's watchdog rules. If those rules require observing the running desktop, leave it open until the watchdog confirms it. The last update result records activation. If the recovery watchdog rolls back, it records the launch failure.

## Local coordinator (MCP)

With Node 24 and dependencies installed, add this checkout to Claude Code (replace the path with its absolute path):

```sh
claude mcp add --transport stdio perkos -- npm --silent --prefix /absolute/path/to/perkos run coordinator
```

The coordinator speaks MCP over stdio and connects only to `127.0.0.1:3170`.
In PerkOS Settings → Devices, enable access (choose **This computer only** for local use)
and open a pairing code. Ask Claude to call `pair` with that six-digit code; its default
device name is “Claude coordinator”. The person pairs it and can remove it in Settings → Devices.
A coordinator cannot approve work or merge it; approval and merge tools are never offered,
and its device permission refuses approvals on the server too.

The token is saved with mode `600` in `$XDG_CONFIG_HOME/perkos/coordinator.json`
(default `~/.config/perkos/coordinator.json`) and never returned in MCP output.
Start with `list_projects`, `list_agents`, and `board`. Use project, agent, and computer
IDs; task arguments and `waits` accept board codes or IDs. `task_result` reads the
agent's result and `tasks.diff`. `sparky_answer` acts on an existing proposed question;
it does not supply free-form text or approve work.

`wait_for` accepts `codes`, `milestones`, and `timeout_ms` (default 60 seconds, maximum
10 minutes). Empty filters or `any` match all. It returns queued matching milestones
once, including events replayed with `?since` after reconnection. If the app restarts
or its retained history expires, read the board to reconcile before waiting again.
Event cursors live for this coordinator process; a new process starts with the current board.

## Board screenshots

Before a release build, run `npm run build:desk-snapshot` to refresh the bundled public desk catalogue from PerkOS, then run `npm run build`. The generated `public-snapshot.json` seeds offline first runs. Local builds can use the checked-in snapshot when offline.

To capture the board for a layout change, run `npm run build`, then:

```sh
npm run shot -- --size 1280x800 --view board --chat open --out .perkos/proof/board-1280.png
```

`--chat closed` hides the chat. The command opens the built board with demo data in an offscreen
window, so it never touches your own projects. It needs a desktop session: an agent cannot run it,
and Linux without a display needs `xvfb-run -a`.

To register a capture view, add a `*.shot.mjs` file in
`src/renderer/src/capture-views/` exporting an array of view definitions.
Each definition has a `name` and a `component` matching a named export in a
`Shot*.tsx` file. Set `componentFile` to the filename without its extension
when it differs from the export name. Set `ready` when the view needs a selector other than
`[data-shot-ready]`. The runner forwards `--chat`, `--team`, and `--density`;
a definition can set additional query values with `query`. Put fixture
expectations in a neighboring `*.test.mjs` file.

For task proof, add a uniquely named JSON array to `.perkos/proof/shots/`.
The app reads groups in filename order and captures the first eight requests.
Use `01-<task-code>.json` for the current task and a `90-inherited-` prefix
for retained proof groups. Keep the capture registry proof under
`90-inherited-00-capture-registry.json`. The old `01-capture-registry.json`
name is reserved and sorts at the same inherited position so task proof takes
priority. Older tasks' `shots.json` sorts at the position of `50-legacy.json`.
