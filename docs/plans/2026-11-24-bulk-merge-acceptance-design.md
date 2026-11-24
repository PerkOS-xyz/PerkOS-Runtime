# Accept selected ready merges

The project's Review column offers a dialog listing only the merge requests that the existing individual Merge control can accept. Nothing is selected initially. The person can open each task's evidence, select specific requests or all currently ready requests, and explicitly choose Merge selected.

Each selection is bound to its request, reviewed commit, pull request and selected merger. The client rereads project and task state before each sequential decision and refuses changed selections. The existing desktop-only merge handler forwards to a linked merger when needed; there is no new approval API or access setting. Manual GitHub merges, blocked requests, archived cycles and paired devices are excluded.

Outcomes are reported individually. A failed or unconfirmed request does not become a success or clear its notice. Closing the dialog stops remaining decisions; work already accepted continues through the normal pipeline. Leaving the project also stops remaining decisions.

The desktop merge RPC may wait for the entire integration and outlive its transport timeout. Submission therefore observes the recorded request for up to ten seconds: a matching request entering merging is an acceptance, not a completed merge. The RPC is issued exactly once and its late rejection is consumed. An ambiguous timeout stops the unsent remainder and asks the person to check the merger before retrying. The dialog names the current task and distinguishes accepted integrations from completed merges.

While sending, the current-task status includes a spinner and the action button reports its busy state to assistive technology. The spinner stops when submission ends; later merge checks are tracked on the board. Reduced-motion preferences keep the indicator static while retaining the status text.

Validation covers mixed selections, stale heads and merger changes, partial failure, cancellation, duplicate clicks, device restrictions and the actual ProjectBoard entry point. Build and repository checks run on an external Mac, followed by a desktop restart and a read-only inspection of the live dialog. No actual merge selection is accepted as part of the UI inspection.
