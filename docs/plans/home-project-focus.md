# Home · Project focus

The project picker scopes every answer to the selected project.

## What I want to know when I open Home

The 2026-11-16 demo values below come from the task report. The fixture column comes from rendering the plain Home screenshot fixture with chat closed and checking the resulting DOM. The 1280 × 800 desktop capture is first in the app’s proof queue. Electron exited with `SIGABRT` in this session, and the available Home screenshot has the Knowledge graph open over the card.

| Question | Reported demo | Rendered Home fixture and gap |
| --- | --- | --- |
| What is my project doing right now? | “Building now” lists one task. The four-color bar and legend summarize Waiting, Building, Review and Done. | The bar has four segments with the legend Waiting 7, Building 5, Review 3 and Done 21. “Building now” follows the legend with five named builds, starting with “TASK-8 Improve runtime behavior 1”. Review only shows a count. |
| Is anything stuck or waiting for me? | “1 sent back” leaves ownership and the next action unclear. | The Runtime changes chip reads “No problems” because the fixture has zero failed, sent-back and merge-blocked tasks. The separate Needs you list still shows a Runtime changes review request and merge decision alongside a Customer research question, with another Runtime changes review under “1 more”. “Waiting 7” gives no owner or next action. |
| Is it moving? | “50%” leads, followed by “3/6 done” and “3 done today”. One build is in progress. | The fixture renders “58%”, “21/36 done” and “21 done today”. The percent and fraction express the same overall progress. Today's count and the build rows answer the question more directly. |
| What finished? | “3 done today” gives the count. | The fixture shows “21 done today”. The completion line has no task names or action to open completed work. |

[Card renderer](../../src/renderer/src/home/HomeDataPanel.tsx) · [Home capture fixture](../../src/renderer/src/ShotHome.tsx) · [Issue counting](../../src/main/core/home.ts) · [Home data contract](../../src/shared/contract.ts)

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
