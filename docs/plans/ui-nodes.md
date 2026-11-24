# Computers, agents and first run

## Desktop evidence

These eight passed images come from PerkOS task proof, attempt 22, in the default PerkOS theme. Each link identifies the saved image by its full proof ID.

- [Computers list · nodes 1440×900](../../../../../proof-images/c1ced1104f9b83a0de33a18d1150a7ddb0d27ce120c57f4dcf1ed683cdd3a0cb.png)
- [Computers list · nodes 1024×700](../../../../../proof-images/1d4303af2441b8724619abec2611af9f9fa9059ffeccd1b2b5b24d364484eead.png)
- [Scrolled Nodes map · nodes-map 1440×900](../../../../../proof-images/4294aa888f55dc13959194a758414e0434a95de852b66873dc02832c9572ac04.png)
- [Agents directory · agents 1440×900](../../../../../proof-images/c598a15b699f3e658d3549da679a5785f68b010b07e24af74b873465a8c908a6.png)
- [Agents directory · agents 1024×700](../../../../../proof-images/cdd297d99c066a985260dbfaacf1e38a3af299914c7c5a78772b4707cf1cd081.png)
- [Startup splash · welcome 1440×900](../../../../../proof-images/cda740945e77bca2d9f60f9a2f0b98826b4d3a3f28284185e85bfc082fea88cf.png)
- [Desk picker · desk-picker 1440×900](../../../../../proof-images/0832eb01611c5243c7604d8d158b7ceb26f4b978de346461aee5f150f5751fae.png)
- [First project question · desk-wizard 1024×700](../../../../../proof-images/b83c67aad4f8cf65186cb971df29527570a9dc60b1cc3ecb286c5408f5913449.png)

## Ranked problems

1. **Show which computers are online before diagnostics.** Both Nodes captures show “2 linked · 1 online now” but the first viewport gives priority to the router warning, local fingerprint, update control and load gauges. Linux workstation is named only in the board warning. Show computer names and connection states before diagnostics. Preserve router warnings, updates, fingerprints and linking.
2. **Keep the selected computer identifiable while browsing map details.** The scrolled Nodes map shows Add an agent, Chat and Edit while the selected computer’s heading is out of view. Keep its name visible while details scroll. Preserve the drawing, geometry, centering, animation and selection.
3. **Put model recovery beside the warning in the Agents directory.** Both Agents captures show four counters and weekly totals between Codex 1’s unavailable-model warning and Edit. Put the existing edit action beside the warning where editing is allowed. Preserve Chat, permissions and save behavior.
4. **Explain which choices work when the desk catalogue is unavailable.** The desk picker reports that PerkOS could not be reached above two saved desk choices and Blank project. Say the displayed desks can still be used. Preserve the saved date, refresh behavior and all choices.
5. **Make the startup status easy to read while setup is waiting.** The Welcome screenshot shows the only current status in a small monospace line under the progress bar and above the checklist. Give the status the size and weight of supporting copy. Preserve status announcements, timing, artwork and reduced motion.
6. **Keep short desk questions and their previews close together.** The compact wizard leaves about 157 pixels between the project name input and the theme preview label, with Next visible in the footer. Move the preview closer to the question. Preserve its appearance, footer access and final review.

## Needs capture

| Screen or state | Evidence still needed |
| --- | --- |
| Theme and size comparisons | PerkOS Light and a network theme, map, Welcome and desk picker at 1024×700, and desk wizard at 1440×900. |
| Computers and map | Initial map selection, local-only and offline lists, and additional update outcomes. The old unlinked 1280×800 captures were named `nodes-update-planned`, `nodes-update-draining` and `nodes-builder-room`. |
| Linking | Join form, approval wait, own-computer and guest invitation settings, invitation sharing and incoming approval. Check focus when waiting replaces the form and after cancellation, denial or expiry. |
| Agent creation and editing | Local and linked create and edit dialogs, restrictions, runtime discovery, empty model lists and failed saves. Check model-loading feedback and return focus. |
| Setup | Startup with check rows and ready status, personal and computer names, model recommendation and full chooser, download progress and errors. Check whether status placement moves between states. |
| Desks | Picker loading, hard failure and no matches, team questions, final review and Blank project. Check action placement on long steps and during refresh. |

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

