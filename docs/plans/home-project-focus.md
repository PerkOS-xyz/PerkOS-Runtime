# Home · Project focus

The project picker scopes every answer to the selected project.

## What I want to know when I open Home

The 2026-11-16 demo and the current Home capture fixture use different data. The demo values below come from the task report. The fixture values come from the fixture and renderer code. The 1280 × 800 Home capture with chat closed is first in the desktop proof queue. Electron exited with SIGABRT in the agent session, so visual verification is pending.

| Question | Reported demo | Current Home fixture and gap |
| --- | --- | --- |
| What is my project doing right now? | “Building now” lists one task. The four-color bar and legend summarize Waiting, Building, Review and Done. | Runtime changes supplies five named builds. The legend reads Waiting 7, Building 5, Review 3 and Done 21. The named work follows the legend, and Review only shows a count. |
| Is anything stuck or waiting for me? | “1 sent back” leaves ownership and the next action unclear. | All three problem counters are zero, so the card renders “No problems”. The separate Needs you list has two Runtime changes review requests and one merge decision. Its initial three entries include a Customer research question, with the second Runtime changes review under “1 more”. The Waiting count is the remainder after Building, Review and Done and gives no owner or next action. |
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

- **Needs attention.** Match requests to both project and organization. Show the count and oldest request, its reason, age and existing action. Show failed, sent-back and merge-blocked counts separately, with “Open project” when only counts are available. Say “Nothing needs you” when there are no requests. Omit any claim about project health when issue data is missing.
- **Happening now.** State the building and review counts and show the first available building task with its existing action. With no builds or reviews, say “No work in progress” and mention queued work when present. With no project choices, say “No projects yet”.
- **Finished.** Lead with “3 tasks finished today”, then “3 of 6 finished overall”. Use the app's existing local-day count. “See project tasks” opens the project so people can find names. The standard progress payload supplies counts, and the optional development flow lacks completion timestamps. Inline names for today's completions would require additional data.

Keep the task board and other Home cards as they are. The [static comparison](../mockups/home-project-focus.html) uses the same moving, stuck and idle projects in each option.
