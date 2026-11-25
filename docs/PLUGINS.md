# Versioned tool plugins

[PerkOS-Runtime-Plugins](https://github.com/PerkOS-xyz/PerkOS-Runtime-Plugins) owns the plugin catalogue. Each plugin has its own folder and releases independently under a tag such as `openscreen@1.2.0`. The repository's `plugin-api/` publishes the versioned wire contract. [Runtime's shared types](../src/shared/plugin-api.ts) mirror it. The plugin release version and its compatible Runtime API range are separate.

## Release contract

The catalogue's [plugin-api](https://github.com/PerkOS-xyz/PerkOS-Runtime-Plugins/tree/main/plugin-api) defines the declaration produced by `definePlugin`. Runtime expects that declaration as JSON at the root of a future `plugin.zip` release asset. The manifest ID and version must match the release tag and desk pin during staging.

| Field | Meaning |
| --- | --- |
| `id`, `version`, `runtimeApi` | Lowercase kebab-case plugin ID, exact SemVer release version, and a supported Runtime API range written with full SemVer versions and optional comparators. |
| `detect` | A `probe` command, a `versionPattern` with a first capture group for the version, and human-readable `installInstructions`. A command has an `executable` and literal `args`. |
| `license` | A `name` and a `policy` of `bundled`, `installed-by-person`, or `not-allowed`. |
| `capabilities` | A list of capability names such as `video.trim` or `design.polish-review`. |
| `use` | Plugin-wide integrations. `shell` entries have an `id` and `command`. `mcp` entries also declare `seats` drawn from `claude-code` and `codex`. `skills` entries list archive-relative `files`. |
| `settings.env` | Mandatory environment variables and their string values. |

Runtime reads the declaration as data before consent. The reader checks the shape, kinds, versions, and relative skill paths. A `not-allowed` declaration retains the same shape as other policies. The consent flow must stop at that policy before probing or offering integrations.

SDK manifest version `0.2` requires Runtime API `2.0.0` and replaces top-level `detect` with `prerequisites`. Each executable requirement names a bare command, a supported version flag, an optional literal stdout prefix, an inclusive minimum, an exclusive upper bound, and platform-specific installation instructions. Runtime checks the first stdout line in a host-controlled environment. The SDK’s version interval excludes prereleases and ignores build metadata.

## Desk lock file

The [Social Video desk](https://github.com/PerkOS-xyz/PerkOS-Desk-Social-Video/blob/main/plugins.lock) ships a `plugins.lock` alongside its desk descriptor. The lock has a fixed catalogue `source` and a `plugins` map from IDs to pins. Each downloadable pin names an exact SemVer version and the SHA-256 of its `plugin.zip` as 64 lowercase hexadecimal characters.

```json
{
  "source": "https://github.com/PerkOS-xyz/PerkOS-Runtime-Plugins",
  "plugins": {
    "ffmpeg": {
      "version": "0.1.0",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }
}
```

Runtime rejects duplicate keys, including repeated IDs written with JSON escapes. Legacy version strings remain readable and resolve as unavailable until the desk supplies digests. An empty or absent lock adds no plugins. The catalogue can include the exact contents of `plugins.lock` as a JSON string in `pluginsLock` on the desk descriptor or catalogue detail response. Runtime validates the lock before saving it with the project's desk descriptor. Another desk release can propose a new lock, with fresh consent for changed pins.

Runtime downloads `plugin.zip` from the catalogue's exact `id@version` release. Verified files are published atomically under `plugin-cache/<id>/<version>/<sha256>` in the Runtime data directory. The resolver allows up to 64 MiB of archive data, 256 MiB of extracted data, 4,096 entries and a 256 KiB root manifest. Archive names must use portable relative paths.

## Catalogue follow-ups

- Publish the serialized manifest and any skill files in each release's `plugin.zip` and add the archive's trusted digest to the desk lock.
- Define portable executable references and how to identify bundled executables by platform. Some declarations use `process.execPath` for probes, which needs a node-specific reference before release serialization.
- Define structured license terms and a denial reason if required by the consent UI. The catalogue currently provides a license name, policy, and prose installation instructions.
- Define per-capability integration mappings and skill seat targeting if a seat must receive only a subset of a plugin's integrations. Structured config overlays would also need a contract beyond `settings.env`.

## Install and consent

1. Resolve the pinned release and verify its archive against the agreed trusted digest in temporary staging, then read and validate the manifest as data. Verify identity against the pin and require bounded extraction with no traversal, links or special files. The digest identifies the approved bytes, while the fixed catalogue and its release review establish publisher trust.
2. Show the person the publisher, release, license and install options, executable and probe arguments, capabilities and seats, affected node, and mandatory settings. Show detection as pending until consent. Declining leaves the tool unavailable for those seats. A disallowed license ends the flow and shows the license name and policy.
3. Record consent against the project, execution node, digest pin and approved seat grants before probing. Runtime checks installed tools and shows per-node results and installation guidance on the project board. Recheck repeats detection on the same node. The host never installs tools or starts services during detection.
4. Activate the verified release through a Runtime-owned Cordis plugin adapter. The adapter must call `desks.requirePluginReady` for the exact pin, seat, agent, and capability before activation and before each call. Give each activation its own disposable scope and register cleanup with Cordis effects. If activation fails midway, dispose the partial scope. On revocation, project removal or version replacement, remove registrations and staged seat config and stop owned processes. Keep shared cached files while another activation references them. Tools installed by the person stay under the person's control.

## How capabilities reach desk seats

The desk picker lists published Social Video releases. Installing a release reads `desk.json` and `plugins.lock` from the same commit and records that tag, commit and lock with the project. Each seat can declare a `uses` array of capability IDs. Runtime requires an unambiguous provider from the project's pinned releases, and the consent review lists the requested capabilities granted to each eligible seat. A grant exposes the eligible integrations declared by that plugin release.

At launch, the team seat, assigned agent, execution node, consent and current detection determine the available tools. Seat setup shows unavailable capabilities and the board holds dependent work until setup succeeds.

Engine-backed runtimes receive named command tools for the turn. Claude Code and Codex also receive turn-local MCP configuration and guidance from the seat's staged skill files. Runtime launches the exact command and arguments under the seat's existing execution and folder permissions and applies the mandatory environment settings. Revocation cancels the active seat scope, removes its staged files and stops its owned processes. Runtimes without a compatible integration report the capability as unavailable.

## Next build tasks

1. **Publish and validate the contract.** Mirror the catalogue API and validate manifest and lock data in Runtime. Cover versions, repeated pins, invalid paths and blocked licenses with fixtures.
2. **Resolve and stage exact releases.** Add a Runtime resolver and cache with digest verification and bounded extraction. Test moved tags, missing assets, corrupt archives and simultaneous resolution.
3. **Add consent and detection.** Add project- and node-scoped consent and the person's review and recheck flow. Test decline, manual installation, detection failures and consent invalidation on pin or node changes.
4. **Activate and dispose Cordis scopes.** Register commands and mandatory settings through the adapter. Test partial activation rollback, teardown and coexistence of versions.
5. **Bind desk seats for the first desk lock.** Add seat capability requests and Claude Code and Codex MCP and skill registration. Use the Social Video desk lock to resolve the pinned versions. Test seat isolation, unavailable capabilities, revocation and end-to-end setup with a fixture plugin.
