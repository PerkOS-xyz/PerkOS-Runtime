# PerkOS Runtime

The PerkOS Runtime desktop app: a local-first home for your agents. Run local models through Ollama, bring the agents you already pay for (Claude Code, Codex, Grok), connect your own Hermes or OpenClaw, and give your bots tasks. With a PerkOS subscription, bots can also run in PerkOS Cloud.

Everything is a plugin. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Develop

Requirements: Node 24 and npm.

```sh
npm install
npm run dev
```

## Board screenshots

To capture the board for a layout change, run `npm run build`, then:

```sh
npm run shot -- --size 1280x800 --view board --chat open --out .perkos/proof/board-1280.png
```

`--chat closed` hides the chat. The command opens the built board with demo data in an offscreen
window, so it never touches your own projects. It needs a desktop session: an agent cannot run it,
and Linux without a display needs `xvfb-run -a`.
