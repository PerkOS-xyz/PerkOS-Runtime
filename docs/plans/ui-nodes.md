# Computers, agents and first run

## Desktop evidence

The earlier desktop review recorded six captures at 1024×700 in the default PerkOS theme. The PNGs and capture log are absent from this worktree. This review uses the recorded observations and labels findings based on renderer source. A fresh `npm run shot` exited with `SIGABRT` before listing presets. No new production build was run.

| ID | Requested view | Capture file | Visible state |
| --- | --- | --- | --- |
| N1 | `nodes` | [shot-2288b8a4-5fbb-444a-ad07-d58c24704c13.png](../../.perkos/proof/shot-2288b8a4-5fbb-444a-ad07-d58c24704c13.png) | List and local diagnostics |
| N2 | `nodes-map` | [shot-799a639f-2899-4118-b6cf-cec55f5137e1.png](../../.perkos/proof/shot-799a639f-2899-4118-b6cf-cec55f5137e1.png) | Selected computer’s details, scrolled to its agents |
| A1 | `agents` | [shot-2ed781a3-1a56-4f1e-89c4-574898796409.png](../../.perkos/proof/shot-2ed781a3-1a56-4f1e-89c4-574898796409.png) | Directory, filters and unavailable model |
| W1 | `welcome` | [shot-6d1c110c-c0cc-4259-81b5-cb59c8db5452.png](../../.perkos/proof/shot-6d1c110c-c0cc-4259-81b5-cb59c8db5452.png) | Startup splash without check rows |
| D1 | `desk-picker` | [shot-d5b4758d-dbe7-476e-96fd-0b66c0d28c95.png](../../.perkos/proof/shot-d5b4758d-dbe7-476e-96fd-0b66c0d28c95.png) | Cached Development and Theme Studio desks |
| D2 | `desk-wizard` | [shot-e5432635-eef5-45f1-9e90-e51c63331e1c.png](../../.perkos/proof/shot-e5432635-eef5-45f1-9e90-e51c63331e1c.png) | Studio’s first question and theme preview |

## Screens and sizes without usable captures

| Screen or state | Why it is missing |
| --- | --- |
| Default theme at 1440×900 | The earlier area review logged three `SIGABRT` failures for Nodes. The [System review](ui-system.md#capture-coverage) records `ui-nodes-1440x900.png`, `ui-nodes-map-1440x900.png`, `ui-agents-1440x900.png`, `ui-welcome-1440x900.png`, `ui-desk-picker-1440x900.png` and `ui-desk-wizard-1440x900.png`. Those images are unavailable here. |
| PerkOS Light and a network theme | No area captures recorded. Use Ethereum as the network theme and verify the applied theme at 1440×900 and 1024×700. |
| Join form and approval wait | The earlier Join form (`shot-0861edf4-1660-4606-9b4a-8e32d601b642.png`) and approval wait (`shot-05d50e05-2748-4300-8ceb-032ae26d1f18.png`) attempts both show the Nodes list with Join highlighted. |
| Invite permissions, sharing and incoming approval | No capture recorded. Review own-computer and guest permissions, the invitation with code and fingerprint, and the incoming request with its decision controls. |
| Agent creation and editing | The Agents capture opens the directory. Its fixture uses no-op handlers for New agent and Edit, so it never opens the local or linked agent dialog. |
| Startup check rows and ready state | No capture recorded. The Welcome fixture renders only the initial checking splash with an empty check list. |
| Personal and computer names | No capture recorded. Review the name question and the separate choice to keep or rename this computer. |
| Model recommendation and full chooser | No capture recorded. Review a ready model, a download in progress, an unavailable model and the full chooser reached through other options. |
| Desk wizard’s final review | The wizard fixture opens on the first question and the capture stops when its theme preview appears. It never advances to the last step. |

## Ranked problems

The order favors obstacles to getting started or resuming work, then friction in routine navigation and project setup.

1. **Startup gives little information while a person waits.** W1 places the progress bar and its small monospace label below the large welcome headline and introductory copy. The label says “Checking this computer for models and agents…” without identifying the current check. `Welcome.tsx` renders check rows when supplied and uses a timed animation for the bar. Give the current check and its result the clearest position, keep that position stable when rows appear, and announce status changes. Verify failed and slow checks in the desktop.
2. **Focus can lose its place when Join starts waiting for approval.** In `JoinComputer.tsx`, waiting removes the entry fields and disables the submit control. The replacement status supplies a verification number, but the component does not direct focus there. Move focus to the waiting status and return it to the form after cancellation, denial or expiry. This finding comes from source review.
3. **The Agents directory buries the route to model recovery.** A1 says “Unknown model” and “Its model is not available.” Edit sits below four task counters and weekly totals. Put the existing Edit action beside the warning when allowed and explain restrictions where editing is disabled. Verify both local and linked entry points.
4. **An empty model picker makes it hard to tell why a linked agent cannot be saved.** `BotDialog.tsx` starts linked model discovery with an empty list and disables saving while the list is empty. The dialog reports fetch errors, but waiting and a successful empty result have no distinct explanation. Show those states beside the picker and retain entered details as the model list arrives. This finding comes from source review.
5. **The first computer fills the compact list before any linked computer appears.** N1 spends the first screen on routing diagnostics, fingerprint, updates and load gauges. Finding which linked computer is online requires scrolling past the local gauges and counters. Put computer names and connection states before diagnostics in `NodesView.tsx` and use a plain connection summary in the heading. Keep update outcomes and the fingerprint available.
6. **In the scrolled map details the computer and drawing disappear from view.** N2 shows agent actions in a narrow right panel and empty space on the left. The fixture deliberately scrolls to the Builder row to check command status. Keep the selected computer identifiable while browsing details and provide a clear route back to the drawing. Compare the initial and scrolled states before deciding how to arrange the panel.
7. **The cached desk choices look like a failed start.** D1 shows a dated cache notice ending in “Could not reach PerkOS just now” above Development, Theme Studio and Blank project. The notice leaves the person to infer whether the cached desks still work. `DeskWizard.tsx` retries automatically and also handles a hard failure or no search matches. Tell people when displayed desks remain usable and keep Blank project easy to find throughout loading and errors.
8. **The first desk question is far from its preview and Next.** D2 shows about 150 pixels of empty space between the project name field and the theme preview label. Next is visible in the bottom-right corner. The wizard’s growing question area supports longer steps. Bring the preview closer to short questions and keep the action row accessible as longer content scrolls.

## Component review and desktop checks

| Area | Steps and interaction checks |
| --- | --- |
| Computers and map | `NodesView.tsx` and `NetworkMap.tsx`. Read status in List or choose Map, then select a computer or agent. The List/Map radio group handles arrow keys. Verify keyboard movement between map selection and details, plus local-only, offline, loading and update outcomes. Check whether changing live data moves the controls. |
| Linking | `JoinComputer.tsx` and `InviteComputer.tsx`. Choose Invite, choose access and share. From Join, paste the invitation, enter address and code, or select an account computer. Submit, compare verification information and approve on the inviting computer. Check focus when a paste hides fields and when waiting replaces the form. Exercise invalid, denied, expired and cancelled requests. |
| Agents | `AgentsView.tsx`, `NodesView.tsx` and `BotDialog.tsx`. Filter if needed, open New agent or Edit, choose role and model, then save. The directory uses pressed filter buttons and the dialog starts on the name and handles Escape. Verify Tab containment and return focus, and exercise empty groups, loading, unavailable models, offline editing and save failures. |
| Setup | `Welcome.tsx`, `NamesStep.tsx`, `FirstRunProgress.tsx`, `ModelStep.tsx` and `SetupWizard.tsx`. Wait for checks, enter or skip a name, keep or rename the computer, and choose a model. Naming uses autofocus and guards against held Enter. Check focus when model actions change, progress and errors during download, and the splash under reduced motion. |
| Desks | `DeskWizard.tsx`. Choose a desk, answer its questions, review and create. Blank project opens a separate path. The modal traps focus and the wizard refocuses the dialog between steps. Check where Tab lands, whether catalogue refresh moves the choices, and whether Back, validation and longer questions leave the footer reachable. |

The capture records describe placement and hierarchy, including the small status text in W1 and A1. Check for at least 4.5:1 contrast for normal text and 3:1 for large text and essential control boundaries in all three themes. Use the component checks above to verify keyboard behavior and layout changes as data arrives.

## Boundaries

- Preserve the task board, its cards, the knowledge graph, and System map drawing, styling, geometry, animation and centering. Adjust the arrangement of controls and details around the Nodes map.
- Preserve computer approval, verification codes, fingerprints, access scopes and restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Use plain English.
