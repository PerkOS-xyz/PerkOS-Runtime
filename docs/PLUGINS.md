# Versioned tool plugins

[PerkOS-Runtime-Plugins](https://github.com/PerkOS-xyz/PerkOS-Runtime-Plugins) owns the plugin catalogue. Each plugin has its own folder and releases independently under a tag such as `openscreen@1.2.0`. The repository's `plugin-api/` publishes the versioned wire contract. [Runtime's shared types](../src/shared/plugin-api.ts) mirror it. Release versions, manifest API versions, and lock formats are versioned independently. An incompatible wire change requires a new API or lock format version, as applicable.

## Release contract

A release publishes one fixed-name archive, `plugin.zip`, with a root `plugin.json` conforming to `PluginManifest`. The archive may include licensed executables and skill files referenced by that manifest. Its ID and version must match the tag and lock pin. Runtime validates the manifest at runtime before applying it. TypeScript types document the shape for authors.

| Field | Meaning |
| --- | --- |
| `apiVersion`, `id`, `version` | Wire API version, lowercase plugin ID and exact SemVer release version. |
| `license` | `bundled` permits redistribution and identifies an archive-relative executable and terms. `person-installed` provides vendor terms and installation instructions via HTTPS URLs. `not-allowed` gives a reason and disables detection, capabilities and settings. |
| `detect` | A version probe with a logical executable name, literal arguments and a pattern whose first capture yields the installed tool version. Runtime resolves the bundled executable within the verified archive or a person-installed executable on the node. |
| `capabilities` | Named capabilities such as `video.record-window`, `video.edit` and `design.polish-review`. Each has a `use` list with command registrations, stdio MCP servers, or skill files. MCP and skill entries declare the supported seat runtimes. |
| `settings` | Mandatory environment variables or supported tool config keys, such as telemetry off, applied in the tool's isolated invocation scope. |

The probe uses a resolved executable path and literal arguments with a timeout, bounded output and a validated version pattern. A probe reports `installed` with the tool version, `missing` with the applicable install details, or `unavailable` with a reason such as a failed probe or an unsupported platform. The tool version can differ from the plugin release version. A blocked release is unavailable and has no probe.

Use entries run against the executable resolved at detection. Command and MCP IDs are local to the release, and skill paths are relative to the archive. The host rejects unknown kinds and settings, conflicting registrations or setting values, invalid identifiers and paths that escape the staged archive. Each required setting must be enforceable before use is exposed. Runtime passes environment variables to tool processes and uses isolated, host-supported config overlays for config keys.

## Desk lock file

Each desk template release ships a `plugins.lock` alongside its desk descriptor. [PerkOS-Desk-Social-Video](https://github.com/PerkOS-xyz/PerkOS-Desk-Social-Video) is the first planned consumer. The following digest is illustrative.

```json
{
  "format": 1,
  "plugins": [
    {
      "id": "openscreen",
      "version": "1.2.0",
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ]
}
```

Format 1 uses strict JSON. IDs match `^[a-z0-9]+(?:-[a-z0-9]+)*$` and appear once per lock. Versions must be exact SemVer strings and digests must be 64 lowercase hex digits. Runtime derives the asset location from the fixed catalogue repo, the exact tag and `plugin.zip`. An empty or absent lock adds no plugins. The project stores the selected desk release and its resolved lock together. Another desk release can propose a new lock, with fresh consent for changed pins. Missing assets, digest mismatches and unsupported formats leave the affected integration unavailable. Multiple projects can use distinct versions with separate activation scopes.

## Install and consent

1. Resolve and verify the pinned archive SHA-256 in temporary staging, then read and validate the manifest as data. Verify identity against the pin and require bounded extraction with no traversal, links or special files. A lock digest identifies the approved bytes, while the fixed catalogue and its release review establish publisher trust.
2. Show the person the publisher, release, license and install options, executable and probe arguments, capabilities and seats, affected node, and mandatory settings. Show detection as pending until consent. Declining leaves the tool unavailable for those seats. A disallowed license ends the flow with its reason.
3. Record consent against the project, node, pin (including digest) and approved seat grants before invoking the probe or installing anything. For a bundled tool, promote the verified files into Runtime-managed storage. For a person-installed tool, show the vendor installation instructions if the executable is missing and let the person install it. Resume by probing on the execution node. Enable the integrations only after detection succeeds.
4. Activate the verified release through a Runtime-owned Cordis plugin adapter. Give each activation its own disposable scope and register cleanup with Cordis effects. If activation fails midway, dispose the partial scope. On revocation, project removal or version replacement, remove registrations and staged seat config and stop owned processes. Keep shared cached files while another activation references them. Person-installed tools stay under the person's control.

## How capabilities reach desk seats

A future desk descriptor field maps each seat ID to the capability IDs it requests. Validate the seat references when reading the desk, resolve capabilities from the project's pinned releases, and require an unambiguous provider for each requested capability. At seat launch, intersect those requests with the person's grants, the node's detected tools and the adapter's supported integrations. Bind all resulting registrations to that project, seat and node. Surface missing or blocked capabilities in seat setup and hold dependent work until its requirements are met.

The command adapter exposes named commands under the seat's existing execution and folder permissions. The Claude Code and Codex adapters register eligible MCP servers and stage eligible skill files in seat-local configuration. The host applies the mandatory settings to each invocation and removes its registrations and files on disposal. Seat instructions and capability names carry no authority to widen the seat's filesystem or execution permissions. A node without a supported adapter reports the capability as unavailable for that seat.

## Next build tasks

1. **Publish and validate the contract.** Publish `plugin-api/` and a fixture release in the external catalogue. Add Runtime readers for manifest and lock, with shared fixtures covering versions, repeated pins, invalid paths and blocked licenses.
2. **Resolve and stage exact releases.** Add a Runtime resolver and cache with digest verification and bounded extraction. Test moved tags, missing assets, corrupt archives and simultaneous resolution.
3. **Add consent, detection and managed installation.** Add node-scoped install state and the person's review flow. Test decline, bundled and manual installation, detection failures and consent invalidation on pin changes.
4. **Activate and dispose Cordis scopes.** Register commands and mandatory settings through the adapter. Test partial activation rollback, teardown and coexistence of versions.
5. **Bind desk seats and publish the first desk lock.** Add seat capability requests and Claude Code and Codex MCP and skill registration. Publish the Social Video desk lock in its own repository. Test seat isolation, unavailable capabilities, revocation and end-to-end setup with a fixture plugin.
