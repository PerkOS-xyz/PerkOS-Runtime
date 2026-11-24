# A2A agents on the Runtime board

Runtime owns the task, approval and merge. PerkOS Transport connects the board to the standalone `@perkos/perkos-a2a` bridge. The package documents standalone pairing and relay connectivity. Confirm the board protocol and single-command launch against the versions that ship. [PerkOS A2A package documentation](https://www.npmjs.com/package/@perkos/perkos-a2a)

## Shared protocol

Use identical schemas and validation fixtures in Runtime, PerkOS-A2A and PerkOS-Transport.

```ts
type board_task = {
  taskId: string
  project: { id: string; name: string }
  repo: { url: string; defaultBranch: string }
  branch: string
  baseCommit: string
  prompt: string
  acceptance: string
  deadlineMs: number
}
type board_task_progress = { taskId: string; line: string }
type board_task_result = {
  taskId: string
  status: 'done' | 'released' | 'failed'
  branch: string
  head: string
  summary: string
  reason?: string
  checks: { command: string; ok: boolean }[]
}
```

Agree on capability negotiation, an authenticated delivery envelope carrying an attempt ID echoed on replies, acknowledgements, replay and cancellation. Propose absolute Unix milliseconds for `deadlineMs` and an empty `head` for releases or failures without a pushed commit. Keep task IDs stable across attempts. Enable push only for compatible bridges.

## Listing and presence

Register an `a2a` runtime plugin with a project-scoped roster and board execution adapter. Use stable namespaced IDs based on Transport pairing IDs. Project the name, runtime and presence into the board picker and builder scheduler. Keep offline and busy agents visible. Stale presence becomes offline, and reconnect refreshes the roster before waking scheduling. Apply project exclusions, pins and capacity (one active task per pairing initially). Existing chat, planning and reviewer runtimes continue to handle their own turns.

## Dispatch and progress

- Integrate remote builders into router placement and `Work` for automatic and manual assignment, retries, send-backs and recovery. Branch into remote execution before local worktree setup or CLI invocation. Keep owned-task fencing, prerequisites, stop and update gates, and access policy. Hold Ask first assignments if the bridge cannot enforce that policy.
- Local and linked Runtime computers still require a ready project folder and task-local writes. The A2A builder clones itself, so its machine needs no Runtime folder. Require verified repository metadata and an eligible Runtime owner with repo access and a ready folder for importing and checking the result. Show a distinct hold if import readiness is missing. Use the task's selected repo in multi-repo projects.
- Persist an owner-fenced lease and reserve capacity before push. Resolve a reachable base and verified credential-free clone URL. Assign a separate task branch per attempt so a late worker cannot overwrite newer work. Include current feedback in the prompt. Keep Runtime paths and credentials out of the payload.
- The bridge clones on its own machine, commits only on the assigned branch, pushes it and reports the commit. Runtime owns PR creation. Support OpenClaw, Hermes, Codex, Claude Code and Grok. The bridge keeps the existing Codex, Claude Code or Grok session as the source and forks it per task into that task's clone, preserving the session's knowledge. Session configuration stays on the agent machine.
- Retry ambiguous sends with the same delivery ID and deduplicate at the bridge. Recover leases before dispatching again after restart. On stop, expiry, owner change or revoke, fence the lease, free capacity and cancel where Transport supports it. Ignore late events.
- Use the existing throttled `work/activity` event for current progress on the task card. Accept only the assigned pairing and active attempt. Bound and redact the line, render it as plain text, clear it on terminal transitions, and save concise outcomes in the task and work journal.

## Results, review and publication

Serialize result processing by task. Validate the authenticated sender, project, lease, task state and exact assigned branch. Persist receipt and make processing restart-safe and idempotent.

- **Done** means handed in. Fetch the assigned ref from the recorded repo using Runtime Git credentials. Verify the fetched head matches the report and descends from the assigned base. Retry a temporarily missing ref within a bound, and hold a mismatched head or unrelated history. Materialize the verified commit in a managed task worktree and record its branch, repository and comparison base. Run Runtime's existing change-size and configured check paths. Display the summary and agent checks as reported evidence alongside Runtime proof.
- Enter the existing `Work` Review transition. Preserve the existing configured approval before `shipTask` opens or reuses a PR. Publish the verified, already-pushed head and recheck it before publication and merge. If it moved, require fresh verification and review. Keep required checks, approved-head gating and the normal merge or empty-change completion path.
- **Released** frees capacity and requeues the task or holds its pin with a reason. **Failed** uses the bounded build retry path and shows the reason on the card. Both stay outside Review. A failed import can retry against the same receipt.
- For person or reviewer send-back, check repair or conflicts, reuse feedback recording and approval reset. Dispatch a new attempt with feedback and use the last verified pushed commit as the continuation base when appropriate. Follow the existing policy for retiring superseded PRs. Any local repair still requires a ready local folder.

## Settings, sign-in and revocation

Add **Connect agents** in Settings with a project selector and paired-agent list. A signed-in person with project agent-management permission selects the runtime and display name. Runtime asks Transport for a short-lived single-use project invite under that person's PerkOS account. Use the main-process account service and agree on a Transport-scoped token or supported exchange. The account service restricts where its bearer token goes and keeps refresh tokens in the keychain.

**Copy invitation prompt** copies a short instruction with one package pairing command. Generate the command from the supported bridge release, quote the invite and arguments, and show expiry and any pending approval. The one command must claim and configure the standalone bridge and start its outbound listener or arrange supported startup. Allow local selection of an existing session for the session-based runtimes. Keep the invite out of logs and clear it from the UI when claimed or expired. Verify online presence independently of claim status.

TASK-704's local MCP invitation in Settings → Devices uses `ConnectAgent.tsx` to configure a local stdio client, issue a code and test the `pair` tool. Keep that flow independently available for local board tools, with separate credentials and status. Transport pairing enables remote board task delivery.

Require PerkOS Cloud sign-in for Runtime's live roster and delivery access, creating or cancelling invites, approval where required, and revoking pairings. The invited bridge claims using the invite and its local identity and reconnects with its scoped relay credential. Both machines authenticate separately to Git. Local work, local MCP pairing, and checks or publication of already imported work keep their existing access requirements. On sign-out pause remote dispatch and reconcile in-flight leases on sign-in or expiry.

Allow authorized users to cancel a pending invite and confirm revocation of a pairing. Transport invalidates its credential and disconnects it. Runtime removes eligibility, fences the lease, and requeues or holds affected tasks with the reason. Preserve history and already verified Review artifacts. Show a retry state if Transport cannot confirm revocation and reconcile before assigning again.
