# Computers, agents and first run

## Capture evidence

The first desktop batch requests eight default-theme views at 1024×700 in `.perkos/proof/shots/01-0-602ce27b-ui-nodes.json`. The desktop runner assigns PNG filenames after successful captures. No matching captures have been verified in this worktree.

| Screen | Registered view or desktop route |
| --- | --- |
| Computer list and bulk update report | `nodes`, `nodes-update-all` |
| Map with computer and agent details | `nodes-map`; select an agent live |
| Invite a computer, choose guest access, share and approve | `device-invite-permission`, `device-invite-guest`, `device-invite-share`, `device-link-request` show the shared components in Devices; verify placement in Nodes live |
| Join by invitation, address and code, or account, then wait | `node-link-join` and `node-link-waiting`; alternate methods live |
| Agents directory and computer filters | `agents`; exercise filters live |
| Agent creation and editing on this or a linked computer | Live from Agents and Nodes |
| Startup splash and checks | `welcome` has no check rows; exercise live startup |
| Name yourself, keep or rename the computer | Live first run |
| Model recommendation, download, offline and all options | Live first run; also verify the ready and on-device variants |
| Desk picker | `desk-picker` shows the cached catalogue; exercise loading, error and search live |
| Desk questions and final review | `desk-wizard` shows a sample first question; use bundled Development and Theme Studio for the live steps |

The app runs at most eight requests per desktop check. Completing the requested matrix needs additional desktop runs for the remaining views and 1440×900 captures. The proof runner accepts no theme override, and the listed views have no PerkOS Light or Stellar variants. Capturing those themes requires support outside this change.

TASK-652 owns the evidence-based ranking and build tasks after the captures are available.

## Boundaries

- Keep the task board, task cards, knowledge graph and System map intact. Nodes map changes concern its surrounding controls and details. Preserve drawing, geometry, colors, animation and centering.
- Preserve computer approval, verification, access scopes and device restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Keep labels in plain English.
