# Project folders on linked computers

On November 23, 2026, the person cloned PerkOS-Runtime-Plugins and PerkOS-Desk-Social-Video over SSH on the Mac Studio and Mac mini. Social Video TASK-1 ran on a computer without a checkout and reached Review without a change.

## Current flow

1. **Adopt.** The rail offers online peers under **Also work on it from**. The app sends the project ID, name, optional goal, and business via `projects.adopt`. The receiver matches or creates a local business and persists a local project with no folder. Shared board data arrives separately. Repeat adoption returns the existing project. [RailProjects.tsx](../../src/renderer/src/work/RailProjects.tsx#L131) · [App.tsx](../../src/renderer/src/App.tsx#L642) · [api.ts](../../src/main/api.ts#L779) · [projects.ts](../../src/main/core/projects.ts#L728)
2. **Offer a folder.** The rail opens the target's Folders field. If the source checkout is under its home, the field suggests that suffix as `~/…`. The receiver expands it under its own home, which works when both computers have the same relative layout. An absolute path copied from `/Users` will usually fail on a Linux computer with its home under `/home`. [RailProjects.tsx](../../src/renderer/src/work/RailProjects.tsx#L275) · [projects-across-nodes.ts](../../src/shared/projects-across-nodes.ts#L174)
3. **Check and save.** Local desktops can use a picker. A typed peer path goes to that peer's `projects.setFolderPath`. The receiver resolves it, checks that it is an accessible directory, and stores it in its local project. This flow has no Git origin verification or clone. [RailProjects.tsx](../../src/renderer/src/work/RailProjects.tsx#L295) · [api.ts](../../src/main/api.ts#L785) · [folder-path.ts](../../src/main/core/folder-path.ts#L26) · [projects.ts](../../src/main/core/projects.ts#L797)
4. **Place and start.** The router advertises directory existence. Scheduler rebalancing checks capacity, agents, runtime access and exclusions without checking for a project checkout. The owner starts against its local project. A configured folder that has disappeared throws, but an unset folder leaves the model workspace undefined and the build can still hand an answer in to Review. [router/hand.ts](../../src/main/plugins/router/hand.ts#L179) · [scheduler.ts](../../src/main/core/scheduler.ts#L145) · [work.ts startTask](../../src/main/core/work.ts#L1821) · [work.ts workspace](../../src/main/core/work.ts#L5262) · [work.ts hand-in](../../src/main/core/work.ts#L5495)
5. **Make the task worktree.** With a Git checkout, the owner reuses the recorded worktree if its directory exists. Otherwise `worktreeAdd` creates or reopens the task branch at the owner's `<dataDir>/worktrees/<projectId>/<taskId>`. For a new branch with origin configured it fetches origin and uses its default branch. Work records the branch, worktree, comparison points and push repository, then runs worktree setup subject to project access. This depends on the project checkout being present already. [work.ts](../../src/main/core/work.ts#L5262) · [git.ts](../../src/main/core/git.ts#L1750) · [worktree-setup.ts](../../src/main/core/worktree-setup.ts)

## Proposed flow

### Repository identity and consent

Resolve the source checkout's actual `remote.origin.url` to a canonical GitHub owner and repository using the GitHub forms recognized by `originAddress`. Share only that identity and its revision as project metadata. Keep absolute paths and provisioning state on the computer that owns them. Show why cloning is unavailable when origin is missing or unsupported, and keep manual folder setup available. An established origin change requires a settings decision and invalidates the old readiness. [git.ts](../../src/main/core/git.ts#L428)

After adoption, the target checks its current folder and returns a preview with the origin and destination. The person chooses **Clone on [computer]** or **Use existing checkout**. Require authenticated desktop human initiator and project-folder access. Bind consent to the project, target, origin revision, destination and action. Recheck those inputs on execution and request fresh consent if they changed.

### Destination and existing folders

Use the target's runtime home and native path functions to resolve a standard location. Check containment, reserved names and case collisions.

| Computer | Example destination |
| --- | --- |
| macOS | `/Users/ana/PerkOS/Projects/owner/repo` |
| Linux | `/home/ana/PerkOS/Projects/owner/repo` |
| Windows | `C:\Users\ana\PerkOS\Projects\owner\repo` |

Keep an already configured and verified checkout. For an unconfigured existing directory, offer reuse when it is the Git root, its origin matches, and it has a usable commit and supports task worktrees. Preserve its branch and working files. A file, symlink, empty directory, non-repository, or different origin at the target blocks automatic setup. Offer another destination or a matching checkout. Check containment and occupancy again before publishing.

### Clone and recovery

The target main process runs a noninteractive clone with its own Git credential helper, SSH sign-in for GitHub, or local `gh` credentials. Keep credentials on the target and out of progress, errors and project metadata. On GitHub access failure, identify the computer that needs sign-in and allow retry afterward. Reuse the host Git execution and GitHub credential handling where applicable. [git.ts](../../src/main/core/git.ts#L504)

Check free bytes on the clone volume and the app data volume that holds task worktrees if it differs. Reserve headroom for checkout and setup. Use repository size as an estimate when available. Handle space exhaustion during the operation too. Report the affected volume and available space, and let the person retry after freeing space or selecting another destination.

Serialize jobs by project and reserve each destination. Clone into an app-owned temporary sibling, validate identity and usability, then publish without overwriting an existing path. Save the folder before publishing readiness. Preserve the prior configuration until success. Cancel or failure cleans up only job-owned staging. After restart, report interrupted jobs and allow a verified, already-published checkout to be attached with consent.

### Rail and task eligibility

Show the target's status in each Folders row. Include needs setup, checking, cloning, verifying, ready, canceled and failed. Show the Git phase and percentage when available and indeterminate progress otherwise. Restore progress on reopening the rail. Offer cancel, retry and actionable errors. Show the verified path when ready, and mark unreachable computers offline with stale status.

For projects enrolled with a GitHub origin, readiness requires a current target-side verification of the configured checkout for that origin revision. A missing, mismatched, offline, stale or unsupported report makes the target ineligible. Verify existing checkouts in place during migration. Preserve local talk-only and ordinary folder projects outside GitHub provisioning.

Require readiness for router handover, scheduler rebalancing and command retry, manual assignment and moves, and dispatch to bound seats. Keep pinned and bound choices while holding the card with the folder setup reason. Unpinned work may use another eligible computer. With no eligible computer, leave the card waiting in Backlog and wake dispatch when a target becomes ready.

Revalidate at receipt and immediately before starting or resuming checkout-dependent work. Hold the task before invoking an agent or consuming a slot if the folder was removed or changed after placement. Validate that reused worktrees belong to the checkout. Show the hold reason on the board and in the rail. Roll out readiness and dispatch gating before enabling the clone action. Older peers provide no positive readiness signal for enrolled projects.
