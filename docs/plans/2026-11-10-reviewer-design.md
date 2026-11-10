# Reviewer before person review

The shared project setting defaults to reviewer for new projects and person for
existing projects. The task owner selects a non-author reviewer from the business,
preferring a different runtime. Offline computers and runtimes unable to disable
commands and writes are excluded.

Each round is a separate shared review entity with a unique attempt id; its round counts send-backs, capped at three.
Failed attempts are labeled separately. Request fields come only from the task
owner’s oplog operations; progress fields come only from the assigned reviewer’s
operations. They never share writable fields.
The owner supplies bounded evidence and a task fingerprint. The reviewer computer
queues it alongside its agent's other work, checks usage, streams activity and
writes progress and verdict. Stop and a 120 second deadline abort the turn. There
is no linked request for the model turn. The owner applies a verdict only to an
unchanged task still awaiting that review. Person decisions and project changes
invalidate pending work. The owner releases unfinished requests after ten
minutes from creation or the reviewer’s start, including offline computers. Approvals do not count as send-back rounds.

The original card shows both agents and review progress; the dialog keeps round
history. Missing reviewers, errors and invalid verdicts leave an explanation for
the person. Shipping is outside this step.

Review authorship relies on the oplog's node ids, which linked computers are trusted not to forge; signed ops are out of scope.
