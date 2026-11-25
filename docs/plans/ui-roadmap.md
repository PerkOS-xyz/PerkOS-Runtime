# UI improvement roadmap

The [build queue](ui-roadmap.tasks.json) puts shared fixes first, then prioritizes decisions, recovery and navigation before lower-impact refinements. Its order breaks ties between tasks that edit the same file. Each such pair has a direct wait from the later task to the earlier one, including shared styles and tests. The shared fixes finish before any screen-specific task starts.

## Problems in priority order

1. **Keyboard focus escapes behind the compact sidebar.** Make the obscured page inert and restore focus after dismissal or navigation. [System review](ui-system.md)
2. **Short windows hide conversation controls.** Keep Home proposals and Send in reach, give the global Chat composer room, and move floating notices clear of active controls. [System review](ui-system.md) · [Home review](ui-home.md)
3. **Shared navigation and project status are hard to read and operate.** Keep long project titles and wait reasons readable, expose filters and reset by keyboard, clarify business scope and Settings, and align shared text and focus styles. [System review](ui-system.md) · [Project review](ui-project.md)
4. **Unavailable chats leave the next step unclear, and motion can displace controls.** Offer a permitted recovery action for each chat state and keep focus and controls stable during notice and shell updates. [System review](ui-system.md)
5. **Review and approval can hide the evidence or lose the decision.** Lead task review with results and checks, recover failed proposal decisions, connect merge stalls to the relevant task, and make Admin chat lead directly to Home confirmation. [Project review](ui-project.md) · [Home review](ui-home.md)
6. **Connection and access failures obscure what the person can do.** Put model recovery on the affected card, show pairing permissions at the point of action, identify online computers before diagnostics, and keep the selected computer and agent recovery actions in context. [Settings review](ui-settings.md) · [Computers and agents review](ui-nodes.md)
7. **Read failures and indirect controls make routine work harder.** Distinguish confirmed data from loading, stale and failed reads. Keep task creation, plan focus, chat destinations, voice actions, proposal scope, knowledge navigation and computer capacity clear where the person needs them. [Home review](ui-home.md) · [Project review](ui-project.md) · [Settings review](ui-settings.md)
8. **Secondary flows need clearer recovery and steadier layouts.** Keep project settings, routines, files and notes recoverable. Explain saved desk choices, make startup status readable, keep previews near their questions, and make theme selection and recent conversations easy to find. [Project review](ui-project.md) · [Computers and agents review](ui-nodes.md) · [Settings review](ui-settings.md) · [Home review](ui-home.md)

## Merged duplicates

- **`home-composer`** combines System’s “Keep the Home composer visible in a short window” with Home’s `home-layout`, “Keep focus and the composer in view as Home changes.” One task covers the shared viewport fix, proposal visibility, scroll and focus behavior, and both reviews’ checks.
- **`project-status`** combines System’s “Keep the project status strip readable with long waiting labels” with Project’s `shell`, “Prioritize common project actions and make the center tabs keyboard accessible.” One task owns header priority, overflow and waiting filters, plus tab semantics and theme contrast.

Each merged task uses the union of its two exact file allowlists and keeps both acceptance descriptions. Their earlier landing in the shared phase changes the original screen-local sequence. The queue orders later work on those same files after the merged task.

## Build order

1. `rail-focus` — Keep keyboard focus inside the open sidebar. [System](ui-system.md)
2. `home-composer` — Keep the Home composer visible in a short window. [System](ui-system.md) · [Home](ui-home.md)
3. `chat-layout` — Give the active conversation room in narrow windows. [System](ui-system.md)
4. `notice-placement` — Keep floating notices clear of the controls people are using. [System](ui-system.md)
5. `project-status` — Keep the project status strip readable with long waiting labels. [System](ui-system.md) · [Project](ui-project.md)
6. `rail-labels` — Make Settings and the active business easy to find. [System](ui-system.md)
7. `shared-controls` — Use one readable control and text scale across the shell. [System](ui-system.md)
8. `chat-recovery` — Make it possible to recover directly from an empty or unavailable chat. [System](ui-system.md)
9. `shell-motion` — Keep shell updates steady and honor reduced motion. [System](ui-system.md)
10. `result` — Lead task review with the result and check outcome. [Project](ui-project.md)
11. `proposal-result` — Keep Home proposal decisions recoverable. [Home](ui-home.md)
12. `notices` — Connect project merge notices to the affected task and its available action. [Project](ui-project.md)
13. `models-recovery` — Make each model connection show its next step and recover from errors. [Settings](ui-settings.md)
14. `admin-chat-link` — Show where Sparky Admin proposals are reviewed. [Home](ui-home.md)
15. `devices-pairing` — Make device pairing and its permissions clear before sharing a code. [Settings](ui-settings.md)
16. `overview-states` — Show which Home information is still being checked. [Home](ui-home.md)
17. `computer-summary` — Show which computers are online before diagnostics. [Computers and agents](ui-nodes.md)
18. `settings-menu` — Make the Settings menu usable without a mouse. [Settings](ui-settings.md)
19. `new-task` — Put the new-task actions together and make start timing clear. [Project](ui-project.md)
20. `plan` — Make focus predictable while drafting and confirming a plan with Sparky. [Project](ui-project.md)
21. `chat` — Keep the project conversation destination and keyboard focus clear. [Project](ui-project.md)
22. `map-detail-layout` — Keep the selected computer identifiable while browsing map details. [Computers and agents](ui-nodes.md)
23. `agent-model-action` — Put model recovery beside the warning in the Agents directory. [Computers and agents](ui-nodes.md)
24. `general-read-state` — Show which General settings were actually loaded. [Settings](ui-settings.md)
25. `voice-controls` — Explain what each Sparky Admin voice control does. [Home](ui-home.md)
26. `voice-test` — Keep the microphone control, status and result together. [Settings](ui-settings.md)
27. `knowledge-navigation` — Keep Home navigation reachable while browsing knowledge. [Home](ui-home.md)
28. `proposal-scope` — Make Home proposal scope clear before confirmation. [Home](ui-home.md)
29. `computer-load` — Distinguish computer load from available build slots. [Home](ui-home.md)
30. `health-warnings` — Make Health warnings understandable alongside the computer status. [Settings](ui-settings.md)
31. `computer-capacity` — Show the builder limit alongside the capacity available now. [Settings](ui-settings.md)
32. `account-status` — Keep Account focused on identity and make sign-in status recoverable. [Settings](ui-settings.md)
33. `settings` — Keep project settings save feedback in view and point to failed fields. [Project](ui-project.md)
34. `routines` — Make routine loading, retry and form focus explicit. [Project](ui-project.md)
35. `content` — Improve file and note recovery around Editor and Knowledge. [Project](ui-project.md)
36. `desk-picker-status` — Explain which choices work when the desk catalogue is unavailable. [Computers and agents](ui-nodes.md)
37. `startup-status` — Make the startup status easy to read while setup is waiting. [Computers and agents](ui-nodes.md)
38. `desk-question-layout` — Keep short desk questions and their previews close together. [Computers and agents](ui-nodes.md)
39. `themes-selection` — Keep the selected theme and its available actions easy to find. [Settings](ui-settings.md)
40. `recent-conversations` — Keep recent conversations easy to resume from Home. [Home](ui-home.md)

## Verification across builds

Use the source reviews’ capture and interaction checks. Compare compact and wide windows, theme contrast, keyboard focus and reduced motion where applicable. Preserve board cards and columns, graph and map rendering, permissions, routing, shortcuts and existing decision behavior. Keep captures in app proof.
