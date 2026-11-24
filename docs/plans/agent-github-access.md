# GitHub access for agents that do not run a command-line tool

Status: plan only, no code. Build tasks are in `agent-github-access.tasks.json`.

## Problem

Command-line agents (Claude Code, Codex, Grok, Gemini CLI, dsh) use the computer's own git and GitHub sign-in. Agents that run no command-line tool on this computer have neither: Hermes, OpenClaw and ZeroClaw (local or remote), and agents paired through A2A. They must never receive the person's GitHub token, and a token placed in a prompt, environment or remote config would leave the computer.

Today the host serves a read-only, run-scoped MCP endpoint, `perkos_github` (`src/main/plugins/runtime-subscriptions/github.ts`). It exposes `github_status`, `pr_status` and `pr_threads`, takes no arguments, pins the repository and branch of the run, and re-checks identity before and after every call. It reads through the host's `gh`. It cannot push.

## 1. What each kind of agent needs

| Agent | Read the repository | Push its branch | Read PR status and review threads |
|---|---|---|---|
| Command-line (Claude Code, Codex, Grok, Gemini CLI, dsh) | Own checkout, own git | Not needed: the app pushes after approval | Own `gh`, or `perkos_github` |
| Hermes, OpenClaw, ZeroClaw on this computer | A checkout of the task folder, or file tools on it | Push of the task branch only | `perkos_github` reads |
| Hermes, OpenClaw, ZeroClaw remote | No filesystem here: file content and diffs through the tool | Same, through the tool | Same |
| A2A agent paired to this computer | Same as remote | Same | Same |
| A2A agent on another person's computer | Its own checkout and access | Its own access | Its own access (section 5) |

In this project the app already commits, pushes and opens the pull request after approval. An agent's own push is therefore optional, for agents that must publish work before approval (for example so a remote run can read it). The first build step covers reads, which every non-CLI agent needs.

## 2. Options

**A. Host-side GitHub tool (extend `perkos_github`).** The app on the computer does git and GitHub on the agent's behalf. Add scoped actions next to the read tools: `read_file`, `list_files`, `diff` and `push_branch`. The agent sends no repository, remote or branch: the host fixes them from the run's pinned identity.
- For: the token never leaves the computer. The identity pinning, drift checks, bearer token and output escaping already exist and are tested. One MCP endpoint serves local, remote and A2A agents. One place to log and refuse.
- Against: each action is code the host must keep narrow. Remote agents need the endpoint reachable, through a relay over the existing runtime connection rather than an open port.

**B. A GitHub plugin in PerkOS-Runtime-Plugins that agents install.** The agent runs the plugin and talks to GitHub itself.
- For: no host code per action.
- Against: the plugin needs credentials, which brings back the token problem. A plugin on a remote agent cannot be trusted to enforce its own limits. Each runtime needs its own install and updates. Rejected.

**C. Short-lived, repository-scoped tokens.** The host mints a GitHub App installation token for one repository and about an hour, and hands it to the agent.
- For: agents use ordinary git.
- Against: an installation token cannot be limited to one branch. A token in the agent's hands can push to any branch of the repository, and the agent can run `git` freely. It also needs a GitHub App and PerkOS cloud minting for every user. Kept only as a later fallback for runtimes that cannot speak MCP, under its own plan.

### Recommendation: option A

Extend `perkos_github` with scoped actions. Reasons: the person's token never leaves the computer; the branch and repository limit is enforced by code the app owns, not by trust in the agent; the identity checks already exist; one endpoint serves every non-CLI agent kind; actions are logged and refused in one place. Option C gives an agent more power than the task needs, and option B moves enforcement to the party we cannot trust.

Planned tools (none takes a repository, remote or ref argument):
- `read_file(path)` and `list_files(path)`: read inside the task folder, size-capped.
- `diff()`: the task branch against its recorded base.
- `push_branch()`: push the task's own branch to the task's own repository.
- Existing: `github_status`, `pr_status`, `pr_threads`.

Not offered: opening, merging or closing a PR (the app does that on approval), creating or deleting other branches, force push, tags, workflows, settings, any other repository.

## 3. Limits, logging and refusal

Limits, enforced in the host and never taken from the agent's request:
- **Pinned identity.** Repository, branch, common git directory, base and origin are pinned when the run starts (already done by `snapshot` and `check`). Every action runs `check()` before and after and refuses on drift or task mismatch.
- **Fixed push command.** The host runs `git push` itself with the pinned origin and the explicit refspec `refs/heads/<branch>:refs/heads/<branch>`. No agent value is placed in the command line. No `--force`, `--delete`, `--mirror`, tags or refspec patterns. Refuse when the branch is the default branch, the recorded base or a protected name.
- **Fast-forward only.** If the remote branch has commits the local branch lacks, refuse. The agent has no way to overwrite.
- **Credentials stay in the host.** The push uses the person's existing git sign-in through a one-shot credential helper in the host process. The token is not written to the remote URL, config, the agent's environment or any output. Output from git and `gh` is filtered so a token-shaped string is never returned.
- **Folder limits.** File reads resolve real paths and refuse anything outside the task folder, `.git` and secrets paths.
- **Run-scoped bearer.** The endpoint stays on 127.0.0.1 with a random bearer per run and the host and origin check. For remote and A2A agents, calls are relayed through the existing runtime connection with the same run binding, and the relay ends with the run.
- **Caps.** Pushes per run and pack size are capped.

Logging: every action, allowed or refused, writes one record to the project's activity log: time, agent, task, tool, repository, branch, result, short reason and pushed commit range, with token-shaped strings redacted. Refusals use fixed wording (for example "GitHub task mismatch") and come back to the agent as tool errors, so it can tell the person.

Refusal tests: other branch, other repository, default branch, force, delete, non-fast-forward, path escape, token in output, drift after a folder change.

## 4. Check access

Check access reports, per agent, what the agent can do. For non-CLI agents it shows a GitHub row produced by the host, not by the agent:
- **Ready**: the person is signed in to GitHub on this computer, the task folder has a GitHub origin and an attached branch, and the `perkos_github` endpoint starts and answers. Detail: "Can read and push `<branch>` in `<owner/repo>`".
- **Read only**: reads work but the push check fails (no push right, protected branch, or push turned off for this agent).
- **Not available**: no GitHub origin or branch, `gh` missing or signed out, or a remote agent whose relay is not connected. The detail says which and how to fix it.
- **Not needed**: a command-line agent (it uses its own access), or an A2A agent on another computer (section 5).

The check does only reads and `git push --dry-run` to the task branch with the fixed destination. It never creates a branch, sends commits, or shows a token.

## 5. A2A agents on other people's computers

These agents never get this computer's GitHub access through PerkOS. They:
- work in their own checkout and push with their own GitHub access, to a branch in a repository they can write to (their own fork, or the shared repository if that person was given access);
- return the result through A2A: a branch and commit reference, plus a summary or patch;
- never receive the `perkos_github` write tools, a token or the relay. They may get the read tools only when the person pairs them for a task, and those return only what the pinned task allows.

On this computer the app fetches that branch with the person's own access, treats it as untrusted input like any pull, and shows it as the task's change for review. Check access shows "Not needed: this agent uses its own GitHub access", and "Cannot reach the branch the agent pushed" when the fetch fails.

## Assumptions and open points

- No control named "Check access" was found in `src` on this branch, so section 4 assumes it lists a per-agent access row. The wiring task names the real files before editing.
- The relay for remote agents reuses the runtime connection. If it cannot carry MCP calls, remote agents wait and local non-CLI agents ship first.
- Option C stays unbuilt unless a runtime cannot speak MCP.
