# Computers, agents and first run

## Desktop evidence

The evidence table uses the eight images from the latest task proof in `.perkos/proof/`. All eight images were inspected and their dimensions were verified. They use the default PerkOS theme at 1024×700. The last two images failed to show their requested states.

| ID | Requested view | Capture file | Visible state |
| --- | --- | --- | --- |
| N1 | `nodes` | `shot-2288b8a4-5fbb-444a-ad07-d58c24704c13.png` | List and local diagnostics |
| N2 | `nodes-map` | `shot-799a639f-2899-4118-b6cf-cec55f5137e1.png` | Selected computer’s details, scrolled to its agents |
| A1 | `agents` | `shot-2ed781a3-1a56-4f1e-89c4-574898796409.png` | Directory, filters and unavailable model |
| W1 | `welcome` | `shot-6d1c110c-c0cc-4259-81b5-cb59c8db5452.png` | Startup splash without check rows |
| D1 | `desk-picker` | `shot-d5b4758d-dbe7-476e-96fd-0b66c0d28c95.png` | Cached Development and Theme Studio desks |
| D2 | `desk-wizard` | `shot-e5432635-eef5-45f1-9e90-e51c63331e1c.png` | Studio’s first question and theme preview |
| L1 | `node-link-join` | `shot-0861edf4-1660-4606-9b4a-8e32d601b642.png` | Nodes list with Join highlighted. The form is absent. |
| L2 | `node-link-waiting` | `shot-05d50e05-2748-4300-8ceb-032ae26d1f18.png` | Nodes list with Join highlighted. The approval message and code are absent. |

### Missing coverage

- The 1440×900 default attempt and the two attempts passing `--theme perkos-light` and `--theme stellar` all exited with `SIGABRT` before Electron could capture a window. The commands and registry inventory are in `.perkos/proof/ui-nodes-capture.log`. The inventory was read directly with `discoverViews()` because even `npm run shot` exited before printing usage. The runner applies themes from registry entries, and neither the CLI nor the proof manifest maps a theme argument to the capture. The registered PerkOS Light and Stellar views depict other areas. Completing the two theme passes for this area requires a desktop session with theme selection or separate capture fixtures.
- Capture the full map with selected computer and agent details and the bulk update report. Reproduce L1 and L2 in a desktop session using the `node-link-join` and `node-link-waiting` registry entries. The current entries expect the invitation input and approval panel respectively, but the proof displays only the list in both cases. Capture invite permission, guest, share and incoming approval, and all three join methods. The registry also has invite and approval fixtures under `devices`; verify the intended Nodes entry point when using them.
- Capture local and linked agent creation and editing, startup check rows, naming and the model recommendation, download, offline, all-options and ready states. Capture picker loading, search and errors, and the Development and Theme Studio questions and final review.
- The proof runner reads at most eight requests per pass and generates new filenames on each run. Use the requested view and dimensions in the table to reproduce the six ranked captures. The failed requests are identified so they can be retried with their state checks.

## Ranked problems

The order favors obstacles to getting started or resuming work, then friction in routine navigation and project setup.

1. **Startup gives little information while a person waits.** W1 gives the illustration the strongest emphasis. The small monospace line says “Checking this computer for models and agents…” without identifying the current check. `Welcome.tsx` renders check rows when supplied and uses a timed animation for the bar. Give the current check and its result the clearest position, keep that position stable when rows appear, and announce status changes. Verify failed and slow checks in the desktop.
2. **The Agents directory buries the route to model recovery.** A1 says “Unknown model” and “Its model is not available.” Edit sits below four task counters and weekly totals. Put the existing Edit action beside the warning when allowed and explain restrictions where editing is disabled. `AgentsView.tsx` gates linked computer editing and `BotDialog.tsx` loads remote runtimes separately. Verify both entry points and save errors.
3. **The first computer fills the compact list before any linked computer appears.** N1 spends the first screen on routing diagnostics, fingerprint, updates and load gauges. A person checking which of the two linked computers is online has to scroll. Put computer names and connection states before diagnostics in `NodesView.tsx` and replace “each node answers with its own subscriptions” in the heading with a plain connection summary. Keep update outcomes and the fingerprint available.
4. **In the scrolled map details the computer and drawing disappear from view.** N2 shows agent actions in a narrow right panel and empty space on the left. The fixture deliberately scrolls to the Builder row to check command status. Keep the selected computer identifiable while browsing details and provide a clear route back to the drawing. Compare the initial and scrolled states before deciding how to arrange the panel.
5. **The cached desk choices look like a failed start.** D1 leads with “Could not reach PerkOS just now” above usable desk choices. `DeskWizard.tsx` retries automatically and also handles a hard failure or no search matches. Tell people when displayed desks remain usable and keep Blank project easy to find throughout loading and errors.
6. **The first desk question is far from its preview and Next.** D2 shows a single short question followed by a large blank band before the preview. The wizard’s growing question area supports longer steps. Bring the preview closer to short questions and keep the action row accessible as longer content scrolls.

## Component review and desktop checks

| Area | Steps and interaction checks |
| --- | --- |
| Computers and map | `NodesView.tsx` and `NetworkMap.tsx`. Read status in List or choose Map, then select a computer or agent. The List/Map radio group handles arrow keys. Verify keyboard movement between map selection and details, plus local-only, offline, loading and update outcomes. Check whether changing live data moves the controls. |
| Linking | `JoinComputer.tsx` and `InviteComputer.tsx`. Choose Invite, choose access and share. From Join, paste the invitation, enter address and code, or select an account computer. Submit, compare verification information and approve on the inviting computer. Check focus when a paste hides fields and when waiting replaces the form. Exercise invalid, denied, expired and cancelled requests. The two images show neither the form nor the wait state, so linking has no visual rank. |
| Agents | `AgentsView.tsx`, `NodesView.tsx` and `BotDialog.tsx`. Filter if needed, open New agent or Edit, choose role and model, then save. The directory uses pressed filter buttons and the dialog starts on the name and handles Escape. Verify Tab containment and return focus, and exercise empty groups, loading, unavailable models, offline editing and save failures. |
| Setup | `Welcome.tsx`, `NamesStep.tsx`, `FirstRunProgress.tsx`, `ModelStep.tsx` and `SetupWizard.tsx`. Wait for checks, enter or skip a name, keep or rename the computer, and choose a model. Naming uses autofocus and guards against held Enter. Check focus when model actions change, progress and errors during download, and the splash under reduced motion. |
| Desks | `DeskWizard.tsx`. Choose a desk, answer its questions, review and create. Blank project opens a separate path. The modal traps focus and the wizard refocuses the dialog between steps. Check where Tab lands, whether catalogue refresh moves the choices, and whether Back, validation and longer questions leave the footer reachable. |

Measure small labels and focus indicators against their backgrounds in all three themes, starting with N1, A1, W1 and D2. Static captures establish placement and hierarchy. Keyboard behavior, motion and theme contrast still need desktop verification.

## Boundaries

- Preserve the task board, its cards, the knowledge graph, and System map drawing, styling, geometry, animation and centering. Adjust the arrangement of controls and details around the Nodes map.
- Preserve computer approval, verification codes, fingerprints, access scopes and restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Use plain English.
