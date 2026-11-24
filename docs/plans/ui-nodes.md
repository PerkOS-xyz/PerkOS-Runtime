# Computers, agents and first run

## Desktop evidence

The app run attached `nodes-update-planned`, `nodes-update-draining`, `nodes-builder-room`, `settings`, `settings-computer`, `settings-models` and `settings-voice`. Its `devices` capture at 1024×700 timed out and was skipped. The eight previously cited PNGs are absent from this run’s attached proof.

## Ranked problems

Ranking is blocked until the app attaches proof for the target screens. Record the attached filename for each state before ranking the findings or starting the corresponding build tasks.

## Needs capture

| Screen or state | Why it is missing |
| --- | --- |
| Compact repeats and theme variants | Capture all target screens at 1440×900 and 1024×700 in default PerkOS, PerkOS Light and Ethereum. |
| Initial map and empty, offline or updating computers | Capture the computer list and Nodes map, including initial selection and details scrolled to agent actions. |
| Join form and approval wait | Both screens are missing from the app proof. Capture the form and the replacement waiting view. |
| Invite permissions, sharing and incoming approval | No capture recorded. Review own-computer and guest permissions, the invitation with code and fingerprint, and the incoming request with its decision controls. |
| Agent creation and editing | Capture the Agents directory as well as the dialogs. Its fixture uses no-op handlers for New agent and Edit, so it never opens the local or linked agent dialog. |
| Startup check rows and ready state | No capture recorded. The Welcome fixture renders only the initial checking splash with an empty check list. |
| Personal and computer names | No capture recorded. Review the name question and the separate choice to keep or rename this computer. |
| Model recommendation and full chooser | No capture recorded. Review a ready model, a download in progress, an unavailable model and the full chooser reached through other options. |
| Desk picker loading, hard failure and no matches | Capture cached results, loading, hard failure and no matches. |
| Desk wizard team questions, final review and Blank project form | Capture the first question and preview, longer team questions, final review and the separate Blank project form. |

- **Join approval focus.** In `JoinComputer.tsx`, waiting removes the fields and disables the submit control. Check keyboard focus in the Join form and waiting view. If focus loses its place, move it to the waiting status and return it to the form after cancellation, denial or expiry.
- **Linked agent model status.** `BotDialog.tsx` starts discovery with an empty list and disables saving while it is empty. Review local and linked create and edit dialogs, including waiting, empty and failure states. If people cannot tell what is happening, show the state beside the picker and retain entered details.

- **Other states to verify.** Capture the restricted agent warning, Blank project placement during loading and errors, and footer access on longer wizard steps. Record startup with check rows to verify whether the status moves. Keyboard focus, live updates and reduced motion need interaction checks.

### Candidate findings and proposed fixes

- **Startup.** The current check may be hard to follow. Give its status a stable position and announce meaningful changes if confirmed.
- **Agent directory.** The counters may separate the unavailable-model warning from Edit. Place Edit beside the warning where permissions allow.
- **Computer list.** Local diagnostics may push linked computers below the fold. Show computer names and connection states first while retaining diagnostics.
- **Desk picker.** The cached-catalogue notice may leave people unsure whether the displayed desks work. Clarify which choices remain usable.
- **Nodes map.** Scrolling may hide the selected computer’s heading. Keep its name visible and provide a keyboard route back to the drawing.
- **Desk wizard.** Short questions and previews may be too far apart. Bring them closer while keeping navigation and creation controls reachable.

## Component review and desktop checks

| Area | Steps and interaction checks |
| --- | --- |
| Computers and map | `NodesView.tsx` and `NetworkMap.tsx`. Read status in List or choose Map, then select a computer or agent. The List/Map radio group handles arrow keys. Verify keyboard movement between map selection and details, plus local-only, offline, loading and update outcomes. Check whether changing live data moves the controls. |
| Linking | `JoinComputer.tsx` and `InviteComputer.tsx`. Choose Invite, choose access and share. From Join, paste the invitation, enter address and code, or select an account computer. Submit, compare verification information and approve on the inviting computer. Check focus when a paste hides fields and when waiting replaces the form. Exercise invalid, denied, expired and cancelled requests. |
| Agents | `AgentsView.tsx`, `NodesView.tsx` and `BotDialog.tsx`. Filter if needed, open New agent or Edit, choose role and model, then save. The directory uses pressed filter buttons and the dialog starts on the name and handles Escape. Verify Tab containment and return focus, and exercise empty groups, loading, unavailable models, offline editing and save failures. |
| Setup | `Welcome.tsx`, `NamesStep.tsx`, `FirstRunProgress.tsx`, `ModelStep.tsx` and `SetupWizard.tsx`. Wait for checks, enter or skip a name, keep or rename the computer, and choose a model. Naming uses autofocus and guards against held Enter. Check focus when model actions change, progress and errors during download, and the splash under reduced motion. |
| Desks | `DeskWizard.tsx`. Choose a desk, answer its questions, review and create. Blank project opens a separate path. The modal traps focus and the wizard refocuses the dialog between steps. Check where Tab lands, whether catalogue refresh moves the choices, and whether Back, validation and longer questions leave the footer reachable. |

Contrast across themes, keyboard behavior and layout changes as data arrives need capture or interaction checks. Check for at least 4.5:1 contrast for normal text and 3:1 for large text and essential control boundaries in all three themes.

## Boundaries

- Preserve the task board, its cards, the knowledge graph, and System map drawing, styling, geometry, animation and centering. Adjust the arrangement of controls and details around the Nodes map.
- Preserve computer approval, verification codes, fingerprints, access scopes and restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Use plain English.
