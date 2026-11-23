# Home · Project focus

The project picker scopes every answer to the selected project.

## What I want to know when I open Home

Screenshot 1 in the app’s proof is the 1280 × 800 Home capture from `npm run shot -- --view home`. Project focus occupies x 279–783 and y 480–800, directly below Needs you, with **Runtime changes** selected.

| Question | What Screenshot 1 shows | What the card answers |
| --- | --- | --- |
| What is my project doing right now? | “Building now” shows five named tasks, TASK-8 through TASK-12. The first three show Ada · PerkOS and the last two show Scout · Mac mini. The legend shows “Building 5” and “Review 3”. | The build list names the work and its owners. Review is visible as a count only. Both sit below the completion figures and flow bar. |
| Is anything stuck or waiting for me? | Project focus says “No problems” and “Waiting 7”. Directly above it, Needs you shows Runtime changes task TASK-22 awaiting review for 2 h and TASK-23 awaiting a decision for 1 h, with “Open task” and “Open PR” actions. | The selected project has at least two visible requests despite the reassuring chip. “Waiting 7” gives no reason, owner or next action for those seven tasks. |
| Is it moving? | The top line leads with “58%” and “21/36 done”, followed by “21 done today”. Five entries appear under “Building now”. | Today's completions and running builds show activity. The percentage and fraction repeat the same overall progress and take the first two positions. |
| What finished? | “21 done today” and “Done 21” give counts. The only task buttons in the card are under “Building now”. | The card tells me how many finished. Finding which tasks finished requires leaving the card, which offers no completion link. |

[Card renderer](../../src/renderer/src/home/HomeDataPanel.tsx) · [Issue counting](../../src/main/core/home.ts) · [Home data contract](../../src/shared/contract.ts)

## Options

| Option | Design | Trade-off |
| --- | --- | --- |
| **A · Attention, now, finished** | Keep the picker and use three plain-language sections in a fixed order, with links to the task or project. | Each answer has a predictable place. The full stage mix moves out of this card. |
| **B · Lead with the project status** | Lead with the most important fact, such as “1 merge needs your decision”, followed by short activity and completion lines. | Fast to scan in a tight space. The headline changes as work moves, and concurrent issues are easier to miss. |
| **C · Keep the flow bar** | Lead with attention, then show the bar and written counts followed by today's completions. | Preserves the stage mix at a glance. It repeats the Active projects donut and takes space away from task details. |

## Recommendation · A

Use the existing dark Home surfaces, small header, native picker, muted secondary text and compact buttons. Use the Home warning accent and written status together. Let the picker and long names wrap on narrow windows.

- **Needs attention.** Match requests to both project and organization. Show the count and oldest request, its reason, age and existing action. Show failed, sent-back and merge-blocked counts separately, with “Open project” when only counts are available. Say “No requests for you” when there are no requests. Omit any claim about project health when issue data is missing.
- **Happening now.** State the building and review counts and show the first available building task with its existing action. With no builds or reviews, say “No work in progress” and mention queued work when present. With no project choices, say “No projects yet”.
- **Finished.** Lead with “3 tasks finished today”, then “3 of 6 finished overall”. Use the app's existing local-day count. “See project tasks” opens the project so people can find names. The standard progress payload supplies counts, and the optional development flow lacks completion timestamps. Inline names for today's completions would require additional data.

Keep the task board and other Home cards as they are. The [static comparison](../mockups/home-project-focus.html) uses the same moving, stuck and idle projects in each option.
