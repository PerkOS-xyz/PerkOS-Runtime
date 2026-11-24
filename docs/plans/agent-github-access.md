# GitHub access for agents without a local CLI

| Agent | Repository read | Task branch push | PR status and review threads |
|---|---|---|---|
| Claude Code, Codex, Grok, Gemini CLI, dsh | Local checkout and the computer's git access | Runtime publishes after approval using the computer's sign-in | Existing GitHub access or the read-only PerkOS tool where supported |
| Local Hermes, OpenClaw, ZeroClaw and locally paired A2A agents | Assigned worktree or scoped PerkOS reads | Scoped request for an app-owned push | Scoped PerkOS reads |
| Remote Hermes, OpenClaw and ZeroClaw configured by the person | Scoped reads over an authenticated runtime connection | App-owned push over that connection where supported | Scoped PerkOS reads over the same connection |
| A2A peers on other people's computers | Their own checkout and GitHub access | Their own access on the assigned branch | Their own access to the task PR and permitted feedback delivered through the board |

Remote runtimes also need an approved way to hand edits back to the app's task worktree. Verify that capability before enabling remote building. The app's existing worktree and check flow owns the resulting commit.

## Options and recommendation

**Extend the host's PerkOS GitHub tool.** The app performs git and GitHub operations under its existing sign-in. The read-only `perkos_github` endpoint in `src/main/plugins/runtime-subscriptions/github.ts` already pins repository and branch identity and serves `github_status`, `pr_status` and `pr_threads`. Add bounded repository reads and a scoped push request. Local callers use loopback. Remote callers require an authenticated, run-bound adapter.

**Install a GitHub plugin from PerkOS-Runtime-Plugins.** A plugin can use the agent operator's own access. A standalone plugin using the host's sign-in would place credentials and scope enforcement on the agent machine. A plugin can serve as a client for the host tool where runtime integration requires one.

**Issue short-lived, repository-scoped tokens.** GitHub App installation tokens support standard Git clients, can be limited by repository and permissions, and expire after an hour. Their documented scope lacks a task-branch constraint, so enforcing it would require separate, verified repository policy. [GitHub App installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

Use the host tool. It reuses existing identity checks and centralizes authorization and audit on the computer that owns the task. The person's GitHub token stays inside the host credential path. PerkOS run credentials authorize calls to the scoped tool only.

## Scope and audit

Bind calls to the authenticated agent, project, task attempt, worktree, repository, branch and recorded base using host-owned task state. Validate identity before each operation. Refuse expired, revoked or superseded attempts, identity drift and extra arguments. Keep loopback private. Authorize remote calls individually over the authenticated runtime connection and close access at attempt end.

- **Repository reads.** `list_files` and `read_file` accept task-relative paths. Confine traversal and symlink resolution to the assigned worktree. Exclude Git internals and configured sensitive paths. Cap bytes, file counts and runtime. Compute `diff` against the recorded base using the task worktree.
- **PR reads.** Verify the task repository, head branch and expected base or recorded PR identity. Refuse mismatched or ambiguous candidates. Preserve existing output bounds, author filtering and treatment of review text as untrusted data.
- **Branch push.** `push_branch` takes no arguments and requests the app's existing publication path. Accept the request only during an active run. Record it as intent if approval is pending, then let the host publish after approval for the exact app-prepared commit, even if the run has ended. Clear pending intent when the task is cancelled or the attempt is superseded. Serialize with publication, verify the effective destination, and push the approved commit via one explicit refspec to the task branch. Use hardened Git and host-managed credentials and configuration. Prevent destination rewrites, hooks, mirror pushes and implicit tag pushes. Refuse default, base or protected branches, additional refs and non-fast-forward updates. Retry the same approved commit and reconcile uncertain outcomes against the assigned remote ref. PR creation and merge follow existing app gates.
- **Audit.** Log allowed and refused calls with time, agent, project, task attempt, operation, repository, branch, outcome, safe reason code and relevant commit IDs. Record push intent before the side effect and reconcile incomplete outcomes. Use fixed tool errors. Keep credentials, raw Git output, file content and review text out of errors and logs. Record authentication failures without trusting the caller's claimed identity.

## Check access

Show a GitHub row for the selected non-CLI agent and task. Check host authentication, task identity, repository and PR read access, tool connectivity and push eligibility independently. Show the assigned repository and branch with an actionable reason when blocked.

- **Ready** means reads and the tool connection work and app policy permits a push request once the commit is approved. Show pending approval separately.
- **Read only** means reads work and push is disabled or known to be blocked. **Unavailable** names the failed prerequisite, such as missing sign-in or an offline relay. Before assignment, report host readiness with branch checks pending.
- CLI agents retain local access checks. External A2A peers show **Uses own GitHub access**. Surface result branch reachability separately when a result arrives.

Keep the check non-mutating. A fixed-destination dry run can diagnose connectivity and some push failures. Success leaves server-side write rules unverified. [Git push documentation](https://git-scm.com/docs/git-push.html)

## A2A peers on other people's computers

Use the delivery and attempt fencing in [the A2A board plan](a2a-board-agents.md). Before dispatch, agree on a readable project repository and an authorized destination for the attempt branch. Start with the shared repository. Support a fork once Runtime can preauthorize it, fetch it and publish from it. Peers clone, commit and push on their machines using their own sign-in. The host tool, relay and host GitHub credentials stay with the person's runtimes.

The peer returns the attempt ID, branch and commit SHA. Runtime fetches only the preassigned repository and ref with its own credentials. Verify the reported SHA and ancestry from the assigned base before importing into a managed worktree. Hold mismatches and surface unreachable branches. Apply configured check isolation and review to the untrusted import. The app opens the PR after approval.

## Build order

Follow the [ordered build tasks](agent-github-access.tasks.json). External A2A rollout waits for the board delivery and result contracts.
