# Home · Project focus

The project picker scopes every answer to the selected project.

## What I want to know when I open Home

Screenshots 3 and 4 in the app’s `npm run shot` proof are the 1440 × 1050 `home-knowledge-maximized` views. The Knowledge graph dialog covers the Project focus card in both. The Home totals remain visible above it.

An earlier 1280 × 800 `npm run shot` Home capture (`shot-313ae982-3e29-4738-a3d9-562ff783cba2.png` in the local proof folder) shows the card unobstructed with **Runtime changes** selected. The saved card detail comes from x 271, y 476 of that image.

| Question | What Screenshots 3 and 4 show | What the earlier Home capture shows about Project focus |
| --- | --- | --- |
| What is my project doing right now? | Home shows “Building 7” across two computers and “In review 3”. The selected project’s work is obscured. | “Building now” names five tasks, TASK-8 through TASK-12, and shows their agents and computers. “Review 3” gives a count only. Both sit below the completion figures and flow bar. |
| Is anything stuck or waiting for me? | “Needs you 4” and “Oldest · 27 h” are visible at the top of Home. The request rows and project status are obscured. | Project focus says “No problems” and “Waiting 7”. Directly above it, Needs you shows Runtime changes task TASK-22 awaiting review for 2 h and TASK-23 awaiting a decision for 1 h, with “Open task” and “Open PR” actions. The card omits both requests and gives the seven waiting tasks no reason or next action. |
| Is it moving? | “Building 7” and “Merged today 4” show Home-wide activity. | “21 done today” and five running builds show recent and current activity for Runtime changes. “58%” and “21/36 done” lead the card and repeat the same overall progress. |
| What finished? | “Merged today 4” gives a Home-wide count without task names. | “21 done today” and “Done 21” give project counts. The card lists only building tasks and provides no shortcut to finished work. |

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
