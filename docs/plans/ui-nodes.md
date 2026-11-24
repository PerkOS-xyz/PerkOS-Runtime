# Computers, agents and first run

## Desktop evidence

The ranking uses the eight PNGs from the PerkOS capture run on November 23, 2026, at 09:16 UTC. The run used the default PerkOS theme, with six screens at 1440×900 and compact repeats for the computer list and desk wizard. The files are in `.perkos/proof/`.

| ID | Requested view | Size | Capture file | Visible state |
| --- | --- | --- | --- | --- |
| N1 | `nodes` | 1440×900 | `shot-13daaa06-724a-414f-ab3e-3a1b4dfe16d7.png` | List and local diagnostics |
| N2 | `nodes-map` | 1440×900 | `shot-85239127-13b9-4d63-ac06-7eae070ee52d.png` | Selected computer’s details, scrolled to its agents |
| A1 | `agents` | 1440×900 | `shot-7c5eb8fe-ef71-409a-96ca-6db1e02a70ee.png` | Directory, filters and unavailable model |
| W1 | `welcome` | 1440×900 | `shot-889a375c-7046-4e36-b295-69adaa0b2b94.png` | Startup splash without check rows |
| D1 | `desk-picker` | 1440×900 | `shot-b55ed6a0-817f-4a8d-be4a-f00c84fc3555.png` | Cached desks and Blank project |
| D2 | `desk-wizard` | 1440×900 | `shot-e1ffd8fb-7936-43c9-bc85-28fa2292e2df.png` | Studio’s first question and theme preview |
| N3 | `nodes` | 1024×700 | `shot-074d8fc5-8d98-4325-b24f-6100f0d7d7ef.png` | Compact list and local diagnostics |
| D3 | `desk-wizard` | 1024×700 | `shot-4f206d13-b232-4c26-ba5e-1c440ed8cf73.png` | Compact first question and theme preview |

## Screens and states that need capture

| Screen or state | Why it is missing |
| --- | --- |
| Compact repeats and theme variants | Needs capture for Map, Agents, Welcome and the desk picker at 1024×700, and for PerkOS Light and Ethereum. |
| Initial map and empty, offline or updating computers | Needs capture. N2 shows the scrolled map state. N1 and N3 show the mixed list with an update waiting. |
| Join form and approval wait | The earlier Join form (`shot-0861edf4-1660-4606-9b4a-8e32d601b642.png`) and approval wait (`shot-05d50e05-2748-4300-8ceb-032ae26d1f18.png`) attempts both show the Nodes list with Join highlighted. |
| Invite permissions, sharing and incoming approval | No capture recorded. Review own-computer and guest permissions, the invitation with code and fingerprint, and the incoming request with its decision controls. |
| Agent creation and editing | The Agents capture opens the directory. Its fixture uses no-op handlers for New agent and Edit, so it never opens the local or linked agent dialog. |
| Startup check rows and ready state | No capture recorded. The Welcome fixture renders only the initial checking splash with an empty check list. |
| Personal and computer names | No capture recorded. Review the name question and the separate choice to keep or rename this computer. |
| Model recommendation and full chooser | No capture recorded. Review a ready model, a download in progress, an unavailable model and the full chooser reached through other options. |
| Desk picker loading, hard failure and no matches | Needs capture. D1 shows the cached catalogue. |
| Desk wizard team questions, final review and Blank project form | Needs capture. D2 and D3 show Studio’s first question and theme preview. |

## Ranked problems

The order favors obstacles to getting started or resuming work, then friction in routine navigation and project setup.

1. **Startup gives little information while a person waits.** W1 places the progress bar and its small monospace label below the large welcome headline and introductory copy. The label says “Checking this computer for models and agents…” without identifying the current check. `Welcome.tsx` renders check rows when supplied and uses a timed animation for the bar. Give the current check and its result the clearest position, keep that position stable when rows appear, and announce status changes. Verify failed and slow checks in the desktop.
2. **The Agents directory buries the route to model recovery.** A1 says “Unknown model” and “Its model is not available.” Edit sits below four task counters and weekly totals. Put the existing Edit action beside the warning when allowed. The restricted variant needs capture.
3. **The first computer’s diagnostics push linked computer states below the fold.** N1 and N3 show the aggregate “2 linked · 1 online now,” followed by routing, fingerprint, updates and load gauges before any linked computer card. Put computer names and connection states before diagnostics in `NodesView.tsx` and use a plain connection summary in the heading. Keep update outcomes and the fingerprint available.
4. **The cached desk notice leaves people guessing whether they can continue.** D1 shows a dated notice ending in “Could not reach PerkOS just now” above Development, Theme Studio and Blank project. Say that displayed cached desks remain usable. Blank project placement during loading and errors needs capture.
5. **The scrolled map details lose the selected computer’s heading.** N2 shows the agent actions while the computer heading is above the viewport and most of the drawing is offscreen. Keep the selected computer identifiable while browsing details and provide a clear route back to the drawing. Capture the initial state before settling on a panel layout.
6. **The first desk question is far from its preview.** D2 and D3 show roughly 160 pixels of empty space between the project name field and the theme preview label, with Next visible at the bottom right. Bring the preview closer to short questions. Footer access on longer steps needs capture.

## Unranked problems that need capture

- **Needs capture — Join approval focus.** In `JoinComputer.tsx`, waiting removes the fields and disables the submit control. Check keyboard focus in the Join form and waiting view. If focus loses its place, move it to the waiting status and return it to the form after cancellation, denial or expiry.
- **Needs capture — linked agent model status.** `BotDialog.tsx` starts discovery with an empty list and disables saving while it is empty. Review local and linked create and edit dialogs, including waiting, empty and failure states. If people cannot tell what is happening, show the state beside the picker and retain entered details.

## Component review and desktop checks

| Area | Steps and interaction checks |
| --- | --- |
| Computers and map | `NodesView.tsx` and `NetworkMap.tsx`. Read status in List or choose Map, then select a computer or agent. The List/Map radio group handles arrow keys. Verify keyboard movement between map selection and details, plus local-only, offline, loading and update outcomes. Check whether changing live data moves the controls. |
| Linking | `JoinComputer.tsx` and `InviteComputer.tsx`. Choose Invite, choose access and share. From Join, paste the invitation, enter address and code, or select an account computer. Submit, compare verification information and approve on the inviting computer. Check focus when a paste hides fields and when waiting replaces the form. Exercise invalid, denied, expired and cancelled requests. |
| Agents | `AgentsView.tsx`, `NodesView.tsx` and `BotDialog.tsx`. Filter if needed, open New agent or Edit, choose role and model, then save. The directory uses pressed filter buttons and the dialog starts on the name and handles Escape. Verify Tab containment and return focus, and exercise empty groups, loading, unavailable models, offline editing and save failures. |
| Setup | `Welcome.tsx`, `NamesStep.tsx`, `FirstRunProgress.tsx`, `ModelStep.tsx` and `SetupWizard.tsx`. Wait for checks, enter or skip a name, keep or rename the computer, and choose a model. Naming uses autofocus and guards against held Enter. Check focus when model actions change, progress and errors during download, and the splash under reduced motion. |
| Desks | `DeskWizard.tsx`. Choose a desk, answer its questions, review and create. Blank project opens a separate path. The modal traps focus and the wizard refocuses the dialog between steps. Check where Tab lands, whether catalogue refresh moves the choices, and whether Back, validation and longer questions leave the footer reachable. |

W1 and A1 show small status text. Contrast across themes, keyboard behavior and layout changes as data arrives need capture or interaction checks. Check for at least 4.5:1 contrast for normal text and 3:1 for large text and essential control boundaries in all three themes.

## Boundaries

- Preserve the task board, its cards, the knowledge graph, and System map drawing, styling, geometry, animation and centering. Adjust the arrangement of controls and details around the Nodes map.
- Preserve computer approval, verification codes, fingerprints, access scopes and restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Use plain English.
