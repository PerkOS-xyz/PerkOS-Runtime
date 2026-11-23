# Computers, agents and first run

## Evidence and captures

The findings below come from reading the renderer and its tests. The available proof images cover other views. Desktop evidence is pending for every screen below. Use 1440×900 and 1024×700 in the default theme, PerkOS Light and Stellar. Record the actual output filename for every capture.

The registered views below have no alternate theme overrides. Use npm run shot with the registered view and requested size for default captures. Set PerkOS Light and Stellar in the desktop session for themed captures, and use desktop navigation to reach states without a registered view.

| Screen reviewed in source | Registered view or desktop route |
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

For the first batch at 1024×700 in the default theme, use `nodes`, `nodes-map`, `agents`, `welcome`, `desk-picker`, `desk-wizard`, `node-link-join` and `node-link-waiting`. The eight-shot limit requires further desktop passes for the full matrix. Use dummy link data. For every view check Tab and Shift+Tab order, initial and return focus, Escape or Back, and scroll access at 1024×700. Check normal text at 4.5:1 and large text and essential controls at 3:1. Compare loading and settled layouts, and repeat transitions with reduced motion.

## Ranked findings

1. **Linking makes it easy to confuse the invitation code with the approval number.** `JoinComputer.tsx` initially shows paste and manual fields, then hides the manual fields as soon as an invitation is typed. The account route still needs an address. Submitting replaces the inputs with a waiting state that retains a disabled Join button. On the other computer, `InviteComputer.tsx` asks for access then shares the invitation, and `LinkRequestCard.tsx` asks for a second number. Give each method a clear entry, retain drafts, and label each number by who supplies and enters it. Move focus to the waiting state and back after cancellation. Preserve identity and permission details at approval. Verify invalid input, cancellation, expiry and refusal as well as successful linking.
2. **Agent editing needs a keyboard-safe way to finish and recover.** Create or edit takes one entry action. `BotDialog.tsx` autofocuses Name and handles Escape but has no Tab containment or explicit focus return. Remote save is disabled when there are no runtime options, which covers loading, failure and a successful empty response. Add focus containment and restoration and expose these three states, including a retry for failure. Lead with destination, name, role and model, then group avatar and optional controls. Keep save errors in sight and check the full keyboard path at compact height.
3. **A failed computer read can look like an empty team.** `useNodes.ts` turns a failed agent read into an empty array when it has no previous response, after which `AgentsView.tsx` and the Nodes list can show an empty team. Distinguish loading, confirmed empty, failed and offline saved results. Provide retry for failed reads and label saved results. Verify recovery alongside confirmed empty and offline cases.
4. **First run obscures when Sparky will be able to answer.** After two naming questions, `ModelStep.tsx` offers ready, download, online or recovery paths. “Continue” appears when ready and while waiting or downloading. `SetupWizard.tsx` adds a readiness-gated Continue and Skip for now. Say whether Sparky can answer now, after the download, or after later setup. Put the consequence next to the action. Name progress for assistive technology and keep status readable during updates. Verify ready, downloading, online, offline and skip cases.
5. **Desk wizard blockers can be hard to find after several steps.** Development has four question steps plus review, and Theme Studio has three plus review. In `DeskWizard.tsx`, the current step is visual, focus falls back to the dialog container, and blockers appear near a disabled Next or in the review. The theme preview repeats on every themed step. Announce the current step, focus its heading, associate blockers with fields, and use a short theme cue until the full review preview. Make cancellation consistent while creation is pending.
6. **The picker can look like it only offers a blank project.** The picker renders Blank project immediately and marks the list busy without visible loading text. It refreshes every five seconds and removes search when the catalogue drops to six entries. Keep the blank option available, explain that a desk is a project template with a team, and give loading, saved, empty and failure messages a stable location. Keep an active search mounted across refreshes. Check focus when opening a desk and returning from the picker.
7. **Routine controls compete with detail.** `NodesView.tsx` puts updates, List/Map and both link actions in one header. `NetworkMap.tsx` places the stats and legend above the drawing and the selected detail beside it. Group the view and link actions, keep update feedback by its action, and let details follow the map when both cannot fit. The Agents directory repeats Chat in two tab stops per card and leaves the local destination of New agent implicit in its header. Keep one clear Chat action and name the destination. CSS sets model metadata at 11px and faint count labels at 9.5px. Measure before making scoped text and token changes. Verify keyboard switching, saved and missing stats, reduced motion and one or several computers.
8. **Startup and naming transitions can move attention away from the next action.** `Welcome.tsx` replaces introductory promises with startup check rows and lets the video buffer or crossfade, with still art for reduced motion. `NamesStep.tsx` uses icon-only submit and different focus targets for keep and rename. `FirstRunProgress.tsx` already announces the step count to assistive technology. Reserve space for the check changes, show the current step in text and give each naming submission a visible Continue label. Retain Enter, held-Enter protection, Back, Skip and reduced-motion behavior.

## Boundaries

- Keep the task board, task cards, knowledge graph and System map intact. Nodes map changes concern its surrounding controls and details. Preserve drawing, geometry, colors, animation and centering.
- Preserve computer approval, verification, access scopes and device restrictions. Preserve agent runtime and save semantics, business boundaries, desk descriptors, project defaults and the final creation review. Keep labels in plain English.
