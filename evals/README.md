# Behavior evaluations

Run manually from the repository root. These paid model calls are separate from
`npm test` and are never run by CI by default.

```
npm run evals -- --dry-run
npm run evals -- --dry-run --case review-oplog-limit
EVAL_BASE_URL=https://your-endpoint/v1 EVAL_MODEL=your-model npm run evals
npm run evals -- --baseline evals/runs/previous.json --stop-on-regression
```

Configure `EVAL_BASE_URL` and `EVAL_MODEL` for your model's chat endpoint, and
`EVAL_API_KEY` when authentication is required. This first slice uses explicit
endpoint configuration rather than reading desktop credentials. It shares the
app runtime's text-only transport. It sends no tools and starts no local process,
model server or agent. Model replies are data and cannot execute commands or
write files. Only the runner writes its report under git-ignored `evals/runs/`.
Dry-run prints the prompts and makes no model calls or report writes.

Each case uses the live `reviewPrompt` or `planPrompt` builder with stored input.
The reviewer system instructions match the app review turn. Each NDJSON record
has an id, mistake, history source, fixture, and grading rule. Fixtures are
minimal reconstructions of the mistakes identified in task history, not verbatim
archived transcripts. They include supplied proof where needed. No tools are
available to fetch additional evidence. Do not store credentials or private data.

A run makes two independent calls per case and a third if their pass/fail grades
differ. The three initial cases cost 6 to 9 calls per full run. Cost depends on
your endpoint and model. Input and output token counts come from runtime usage;
missing usage is reported as incomplete. Set `EVAL_INPUT_PRICE` and
`EVAL_OUTPUT_PRICE` to your prices in dollars per million tokens to print dollar
cost. Missing prices or usage produce an unknown cost, never a zero estimate.
Failed requests can still incur costs that the endpoint does not report.

Review cases require a valid final `send back` verdict, including a reason.
The plan rule rejects empty or malformed plans and checks file overlap against
transitive dependencies. Concurrent tasks may not name the same file; a single
combined task or sequential tasks pass. This rule evaluates declared files,
not whether an eventual implementation changes undeclared files.

Reports preserve raw answers, errors, token usage, model, endpoint, and per-case
pass rates. Any failed sample gives a nonzero exit status. A regression means a
case with all samples passing in the baseline has any failed sample now.
`--stop-on-regression` stops before the next case, after saving the current one.
Case ids must stay stable for baseline comparisons. Missing baseline cases are
new cases, not regressions. Sampling provides a warning signal, not certainty.
