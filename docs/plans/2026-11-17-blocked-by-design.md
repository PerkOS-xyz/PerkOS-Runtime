# Blocked by task numbers

Both task dialogs use an optional text list, accepting TASK-41, task-41, or 41 with commas or spaces between numbers. A separate draft preserves typing without resolving prefixes. Blur, Enter, and confirmation resolve the whole list atomically against the project's tasks, preserve order, and ignore duplicates. Empty clears dependencies.

Resolved tasks appear as removable chips. The Edit dialog's Predecessors line uses the same resolved list. Unknown numbers, self-dependencies, and direct or transitive cycles show one sentence under the field and prevent saving or starting. Save and start use the freshly resolved ids, avoiding stale React state when confirming directly from the input.

Storage remains task.parents; existing card labels and scheduling remain unchanged. Dialog regression tests cover parsing, deferred resolution, errors, and chip removal; existing work tests cover waiting until every predecessor is Done.
