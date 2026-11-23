# Computers, agents and first run

## Desktop evidence

I opened all eight desktop images in `.perkos/proof/` and verified their dimensions. They use the default PerkOS theme at 1024×700. The last two images failed to show their requested states.

| ID | Requested view | Capture file | Visible state |
| --- | --- | --- | --- |
| N1 | `nodes` | `shot-5e84cc94-0f3c-4bc0-af35-b63f14eca231.png` | List and local diagnostics |
| N2 | `nodes-map` | `shot-c3173da8-ecc2-45c6-9712-d6f3bf513207.png` | Selected computer’s details, scrolled to its agents |
| A1 | `agents` | `shot-fc6e9ba0-66e4-457d-96bf-c5e455487cbc.png` | Directory, filters and unavailable model |
| W1 | `welcome` | `shot-9ff2f3c3-f8ae-499d-8394-4a67be00e364.png` | Startup splash without check rows |
| D1 | `desk-picker` | `shot-3a8f295a-fcec-4b14-95fe-33ace59b0667.png` | Cached Development and Theme Studio desks |
| D2 | `desk-wizard` | `shot-3803c219-8c8f-44fb-8117-044fdfb8d8d7.png` | Studio’s first question and theme preview |
| L1 | `node-link-join` | `shot-314b9a06-db04-43e9-bf1e-33a25f90e489.png` | Nodes list with Join highlighted. The form is absent. |
| L2 | `node-link-waiting` | `shot-aa486391-1181-421e-bd80-2d39e454c8d9.png` | Nodes list with Join highlighted. The approval message and code are absent. |

### Missing coverage

- Capture the area at 1440×900 in default PerkOS and at both sizes in PerkOS Light and Stellar. The desktop runner takes eight requests per pass. The registry applies theme overrides per view, and these views have no PerkOS Light or Stellar variants. The proof request format has no theme option.
- Capture the full map with selected computer and agent details and the bulk update report. Replace L1 and L2 and capture the invite permission, guest, share and incoming approval states in Nodes. Include all three join methods.
- Capture local and linked agent creation and editing, startup check rows, naming and the model recommendation, download, offline, all-options and ready states. Capture picker loading, search and errors, and the Development and Theme Studio questions and final review.
- The earlier attempt’s tracked request file, `.perkos/proof/shots/01-0-602ce27b-ui-nodes.json`, needs separate cleanup. Changing it or the capture fixtures falls outside the two-file scope.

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
