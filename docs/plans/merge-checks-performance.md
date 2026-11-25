# Merge-check performance

## November 23 baseline

The PerkOS app journal in `data/logs/2026-11-23.jsonl` covers 00:00:21–15:57:19 UTC in this sample. Filter to the Runtime changes project and group by event and task ID. For check events, use `data.kind == "merge"`, split `check.finished` by phase, label, status and reuse, and use recorded wall-clock durations. Counts are event counts unless labeled as tasks. This window includes work approved earlier and ends with work still in flight.

The journal identifies these events as coming from a Mac Studio with 14 logical processors. The reported laptop incident was a separate observation of load near 23 on 12 cores with 15 tasks active. The Studio's highest one-minute load sampled at merge check completion was 46.78. Load is a machine-wide measure. These logs cannot attribute CPU time to Vitest, its subprocesses, other tasks or macOS scanning, and contain no laptop measurements.

| Stage in execution order | Behavior | Observed wall time |
| --- | --- | --- |
| Approval and dispatch | App records approval for a specific head. Work routes to the owner or selected merger, and can retry through the board scheduler. | 40 distinct approved tasks in the window. Across 32 merge completions, the app's approval-to-merge clock had a median of 81m 32s, range 21.83s–175m 30s. This includes scheduling and retries. |
| Preflight | Fetch the PR and origin, verify identity, approval, default branch, head, permissions, configured checks, diff limits and sensitive paths. The person-approved merger route also checks applicable GitHub statuses. | Preflight has no separate timer. See the traced attempt below for its combined budget with checkout. |
| Prepare candidate | Prune stale worktree metadata, create a detached temporary worktree at base, merge approved head without committing, and record the candidate tree. Group and peer paths can create additional worktrees. | Checkout and local merge have no separate timers. The single-candidate worktree is created before waiting for a check slot. |
| Wait for a machine check slot | CheckLine shares the local pool with builders. Merges get priority for the next free slot. An idle retry waits for an empty line. | 43 of 148 starts waited (29%, 21 tasks). Median among waits 94.92s, range 1.03–384.58s. Their queue snapshots reported 2 ahead 32 times, 3 ahead 10 times and 6 ahead once, counting active work and eligible pending entries of either kind. |
| Set up dependencies | Setup marks completion inside the worktree. On macOS, a safe install command and matching lockfile permit copy-on-write cloning of the project root's installed `node_modules` with `cp -cR`. If reuse is unavailable, the configured fallback is `npm ci --include=dev --no-audit --no-fund`. Each fresh worktree starts without the marker. | 148 successful setup events, median 3.13s, range 2.73–8.15s. The success records do not distinguish clone from install, and they do not measure scanning after setup. |
| Run checks in sequence | With no explicit checks in `perkos.json`, package scripts select `npm run typecheck` then `npm test`. Typecheck runs two no-emit TypeScript invocations. Tests run `vitest run`. There is no production build (0s for that step). | 101 fresh typechecks, median 8.76s (7.57–10.86s). 98 passing fresh test commands, median 271.12s (242.48–378.42s). Five failing test events, median 283.62s (244.39–320.20s). These are command events, including grouped work, and can repeat per task. |
| Validate, clean up, finalize | Verify tracked contents and tree, remove the detached worktree, and on the precheck path acquire the project merge turn afterward. With the turn held, reread base and PR, revalidate approval and head, and send the SHA-guarded GitHub merge request. If base moved, recheck or verify group coverage. When checks run within a turn, cleanup happens before releasing it. | 39 paired turn holds, median 4.68s, range 1.46–323.92s. Turn hold includes revalidation and the GitHub call and can encompass a recheck. Cleanup and the API call have no separate timers. Successful merge invocation duration had a median of 269.74s (8.64–995.90s). |

One fresh example, TASK-587, logged a 264.22s successful invocation. Subtracting its 263.53s attempt duration from the attempt finish timestamp gives 00:41:14.367 UTC. The check slot started 1.80s later with no queue wait, so this interval covers preflight and checkout together. Setup took 2.84s, typecheck 7.57s and tests 242.48s. From test completion to taking the turn took 3.93s, including tree checks, cleanup and turn acquisition. Turn hold through return took 4.26s. Total time since approval was 597.64s, including earlier activity outside this invocation.

## Workers, retries and overlapping merges

- The checked-out `vitest.config.ts` selects half the available parallelism rounded down, bounded to 1–4 workers. That gives a maximum of four on both machines. CheckLine Auto gives a 12-core machine two slots, dropping to one above 0.8 load per core, and a 14-core machine three slots or two under load. Its per-slot worker recommendation is cores divided by slots, rounded down, but `proof.ts` honors an explicit project limit and doesn't inject its own flag here. Two concurrent suites can therefore use eight Vitest workers plus subprocesses. The journal does not record the effective worker count or historical config, so four is an inference from the checked-out config.
- Two of 103 fresh merge test events (1.9%) were identified as failures only in an untouched file. Both hit the same watcher case in `tests/knowledge.test.ts`. The merge path disables the in-place untouched-file rerun and schedules one idle retry with a ten-minute delay. TASK-676 logged a second full test command of 252.91s after its 310.52s failure. That pass ended 26m 07s after the first failure. TASK-627 had a retry scheduled and no second run visible in the window. The other three failures are excluded from this count. Other failed-check paths can compare failed commands with the base in another temporary worktree or retry a merge attempt. The base comparison commands inside an attempt lack separate completion timing.
- Project merge serialization is separate from the machine check line. There were 95 project-turn wait retry notices across 21 distinct tasks, and 95 stopped attempts with the turn-timeout reason. A timeout can follow prechecks and uses a five-minute wait budget and a two-minute retry delay in these records. Repeated notices are not independent tasks or a measure of queue depth. Both queue counts include repeated attempts and should not be added to estimate unique blocked tasks.
- Same-tree cache reuse already exists. It keys on computer, tree, command, Node version and lockfile fingerprints and uses passing entries under 24 hours old. A failure invalidates the corresponding pass. There were 47 typecheck and 45 test cache hits. The test hits cite a median 268.76s previous command duration. They avoid command execution, while the single-candidate path still prepares the worktree and runs setup first. The journal doesn't distinguish a pass first produced during review, build or an earlier merge.
- Grouped checks already exist too. Ten groups passed (2–6 heads), one failed and fell back to solo checking, and 20 proof reuse events spanned 13 tasks. Group proof covers an ordered sequence if the remaining heads still reproduce the checked final tree. Intermediate trees can differ from that final tree. The current implementation can spend a full check on a candidate before discovering that main moved or a group became available.

## Instrumented sampling

Join journal entries by `mergeAttemptId` across computers. Use the task and approval timestamp to associate retries and the approved-head worktree that can span multiple attempts. Keep the preflight, checkout, project-turn wait, finalization, GitHub merge request and cleanup durations from `merge.phase`. The GitHub request is included in finalization. Machine-slot wait and queue counts come from `check.started` and `check.abandoned`. Setup mode, command timing and cache provenance come from `check.finished`. The worker cap is the check slot's recommendation. Effective workers is Vitest's resolved maximum for the primary command when the project's reporter supplies it. Live worker and child process counts require OS sampling.

For the laptop and Studio comparison, use the same Runtime revision, candidate tree, Node version and check-slot setting on both machines. Run matched idle and overlapping workloads. Label each attempt by setup mode and fresh, cached, grouped or peer proof. Keep queue waits separate from command wall time and record one-minute load per core at slot start and check completion. Collect child-process CPU and filesystem activity in the same time window with macOS monitoring. Record available samples, medians and ranges for each cohort before comparing the two hosts.

The historical baseline covers 1,620 merge check completion events across projects from November 18–23, all on the 14-processor Studio. The local journal contains no events carrying a merge attempt ID and no laptop records. Collection is blocked until the laptop journal and matched runs of the instrumented revision on both machines are available. Those runs are also needed for process and filesystem attribution. Expected direct time saved is 0 seconds.

For solo candidate reuse, measure checkout and cleanup separately from the skipped setup and command time. A full local-cache hit has passing command events with `reused: true` and no setup event for that candidate. App-run fresh checks requested in Review appear as `proofProducer: manual`. A linked check computer can use its own cache after reconstructing and validating the requested tree.

For fresh solo checks, compare `checkout`, `dependency-preparation` and `cleanup` durations by `worktreeReused` and `worktreeRetained`. Only `setupMode: warm` indicates that dependency validation passed and installation or cloning was skipped. The preparation phase includes runtime validation and the dependency scan so the warm and cold durations can be compared directly. Filesystem and scanning savings still need matched samples on the merger.

For untouched-file retries, use `merge.again.stuckMs` for scheduler delay, then join the retry check and merge outcome by task and approval. Compare the elapsed time from the first failed suite to the next passing proof. On a failed idle retry, recognized runners can run the attributed untouched files for up to 60 seconds. The failed check reports `diagnosticMs` and `diagnosticStatus` when it ran that diagnostic. Subtract `diagnosticMs` from the event duration when comparing full runs. The November 23 baseline has one visible completed retry at 26m 07s and no targeted diagnostic runs. Keep the existing retry schedule until post-change samples show how much time is spent waiting and how often the targeted result differs from the full suite.

## Ordered plan

1. Instrument the missing phases and provenance. Correlate approval, attempt, candidate identity, queue depth, checkout, setup mode, actual workers, command runs, lease wait, GitHub calls and cleanup. Record laptop and Studio runs under comparable load, including child processes and filesystem activity. Target zero direct time savings. Use this baseline to prevent attributing the same skipped run to multiple changes.
2. Reuse exact passing proof before doing dependency setup. Start with the existing local cache, retaining freshness, command/environment identity, approval, tracked-tree and final remote checks. Allow reviewer proof only when it attests to the same candidate and trusted execution context. A stable main helps produce a matching tree. A matching base alone is insufficient. Expect about 3s saved in setup on a current hit, plus unmeasured checkout and cleanup if proven unnecessary. Each additional eligible full hit avoids roughly 280s of commands. Tune the existing idle retry using measured watcher failures and compare targeted diagnostics while requiring valid passing proof before merge.
3. Coalesce already-approved work earlier through the existing grouped path. Measure avoided speculative runs, and stop group consumption on base or head drift, invalid approval, conflict, or missing prefix coverage for any independently published state. A full run on a final tree can safely gate atomic publication of that exact tree when supported. Fall back to individual verification otherwise. One avoided fresh full command run per extra qualifying task is worth about 280s before queue effects. Group failure can cost a full run before fallback.
4. Bound aggregate Vitest workers on the merger. Compare effective caps of 2, 3 and 4 under overlapping builds using queue wait, suite wall time and desktop responsiveness. Preserve lower project caps. Budget 0s direct savings pending measurement because fewer workers may increase an isolated run's wall time.
5. Prototype a leased warm check worktree for cache misses. Key the dependency layer on lockfile, runtime and setup identity, validate checkout and clean tracked/untracked state before every job, discard it on failure to reset, and isolate it from task worktrees. Expect roughly 3s of median setup savings per eligible miss, with checkout, deletion and file-scanning savings to measure. Gate rollout on isolation and crash-recovery tests.
6. Shadow affected-test selection with full runs before enabling any narrower gate. Treat docs-only changes separately, and use full checks for shared configuration, lockfiles, tooling, unclassified paths and uncertain dependencies. Compare against full runs, retain typecheck, and add a scheduled full run on main with alerts and automatic fallback when stale or red. A 60s selected suite would save about 211s per eligible fresh run against the measured median. That is a target, excluding scheduled-run cost, and applies after reuse and grouping.


## Merger worker budget results

The focused benchmark ran two check slots with one build and two merge checks per trial. Each check ran six affected Vitest files. Admission used a synthetic load of zero while the harness sampled actual one-minute load every 250 ms. The sample records identify a 14-processor host but omit the hostname and candidate revision. Rows are in collection order, with per-check values listed in submission order (build, merge, merge).

| Budget | Effective workers by check / peak total | Queue waits (s) | Focused check times (s) | Trial wall (s) | One-minute load start / peak |
| ---: | --- | --- | --- | ---: | --- |
| 2 | 1/1/1 / 2 | 0.000 / 0.000 / 9.297 | 9.384 / 9.296 / 8.388 | 17.684 | 8.150 / 8.150 |
| 3 | 2/1/2 / 3 | 0.000 / 0.000 / 5.065 | 5.065 / 9.663 / 5.040 | 10.105 | 7.354 / 7.354 |
| 4 | 2/2/2 / 4 | 0.000 / 0.000 / 5.648 | 5.663 / 5.648 / 4.743 | 10.391 | 6.918 / 6.918 |
| 4 | 2/2/2 / 4 | 0.000 / 0.000 / 5.415 | 5.428 / 5.415 / 4.726 | 10.141 | 6.389 / 6.389 |
| 3 | 2/1/2 / 3 | 0.000 / 0.000 / 5.091 | 5.091 / 9.631 / 5.039 | 10.129 | 6.034 / 6.034 |
| 2 | 1/1/1 / 2 | 0.000 / 0.000 / 9.215 | 9.215 / 9.315 / 8.417 | 17.631 | 5.820 / 5.820 |


Every focused trial peaked at its starting load, and baseline load varied across trials. Focused regression tests cover delayed admission and queued cancellation for budgets 2, 3 and 4, and a standalone cap check observed one effective worker with four reserved.

### Controlled full-suite benchmarks

The coordinator ran one trial per budget on PerkOS with 12 logical cores and Node v24.22.1, using revision `35064688ead52f1ba7d474f9ebaa19a902c05d1d`. Each trial ran two overlapping full suites through CheckLine from separate checkouts with locked dependencies. Checkout and dependency setup were outside the timed portion. Starting one-minute loads differed by less than one point.

| Budget | Effective workers A / B | Queue A / B (ms) | Full suite A / B (s) | Both checks finished (s) | One-minute load start / peak |
| ---: | --- | --- | --- | ---: | --- |
| 2 | 1 / 1 | 0 / 0 | 1143.24 / 1141.96 | 1143.25 | 4.73 / 17.10 |
| 3 | 2 / 1 | 0 / 0 | 588.27 / 1142.38 | 1142.38 | 5.39 / 14.19 |
| 4 | 2 / 2 | 0 / 0 | 611.23 / 609.95 | 611.23 | 4.67 / 11.13 |

All six suites passed. Budget 4 completed the pair about 531–532 seconds sooner than budgets 2 and 3. Peak one-minute load above baseline was 12.37, 8.81 and 6.46 for budgets 2, 3 and 4, respectively. Expected production savings remain **0 seconds** pending comparison with prior production behavior.

Studio retains `budget-2.json`, `budget-3.json`, `budget-4.json` and the report in `/Users/zknexus/perkos-work/task-714-benchmark.ZV4sRa`. The coordinator retains the runner logs and baseline samples.

### Full-suite benchmark reproduction

1. Reserve one quiet merger node with at least four available CPUs and pause unrelated checks. Record the app-verified candidate revision and, if different, its candidate tree. Have the app provision two fresh isolated candidate directories per budget, using that revision and identical locked dependencies. Each directory needs its own writable checkout, dependencies and test caches. Complete setup before timing and use the same revision for the harness checkout.
2. Save the harness below as `.perkos/proof/worker-budget-full.mts` in the harness checkout. Run the following from that checkout once per budget in order 2, 3, 4, with the budget's two absolute candidate paths and an existing, empty absolute proof directory. Before each trial, wait for both previous checks to exit and for `node -p "require('node:os').loadavg()[0]"` to settle near the quiet baseline. Record the baseline range. Clearing the inherited cap lets the trial exercise the configured budget while still honoring the checkout's Vitest cap.

   ```sh
   env -u PERKOS_TEST_MAX_WORKERS node --import tsx .perkos/proof/worker-budget-full.mts \
     "$REVISION" "$BUDGET" "$CHECK_A" "$CHECK_B" "$PROOF_DIR" \
     > "$PROOF_DIR/budget-$BUDGET.json"
   ```

3. Attach the three JSON records and six runner logs to task proof. Report revision, node, starting and peak one-minute load, effective workers per check and in aggregate, queue waits from submission to admission, both full-suite command durations, and pair wall time. Checkout and setup are outside command timing. A failed suite, missing worker report, mismatched effective counts or missing overlap invalidates the trial. Keep its logs and rerun in fresh directories. Compare budgets 2 and 3 against 4 at comparable starting loads, using both the absolute peak and its increase over the starting load. Compare with prior production behavior before revising the production savings estimate.

<details>
<summary>Full-suite benchmark harness</summary>

```ts
import { createWriteStream, realpathSync } from 'node:fs'
import { availableParallelism, hostname, loadavg } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { CheckLine } from '../../src/main/core/check-line.ts'
import { runChecks } from '../../src/main/core/proof.ts'

const [revision, budgetArg, first, second, output] = process.argv.slice(2)
const budget = Number(budgetArg)
if (!revision || ![2, 3, 4].includes(budget) || !first || !second || !output) {
  throw new Error('Usage: worker-budget-full.mts REVISION {2|3|4} CHECK_A CHECK_B LOG_DIR')
}

const folders = [realpathSync(first), realpathSync(second)]
if (new Set([...folders, realpathSync(process.cwd())]).size !== 3) {
  throw new Error('Use two isolated candidate directories separate from the harness checkout')
}

const cores = availableParallelism()
// Keep admission comparable; measure actual OS load independently.
const line = new CheckLine({ cores: () => cores, load: () => 0 }, budget)
line.choose(2)
const loadStart = loadavg()[0]!
let loadPeak = loadStart
const sampleLoad = () => { loadPeak = Math.max(loadPeak, loadavg()[0]!) }
const monitor = setInterval(sampleLoad, 1000)
const began = performance.now()

try {
  const jobs = await Promise.allSettled(folders.map(async (folder, index) => {
    const code = String(index + 1)
    const log = createWriteStream(join(output, `budget-${budget}-check-${code}.log`), { flags: 'wx' })
    const logDone = finished(log)
    // Surface file errors when the command completes.
    void logDone.catch(() => {})
    const queued = performance.now()
    try {
      return await line.run({ code, kind: 'merge' }, async ({ workers }) => {
        const admitted = performance.now()
        let commandStart = admitted
        let commandEnd = admitted
        let fullSuiteMs: number | undefined
        let effectiveWorkers: number | null | undefined
        const [proof] = await runChecks({
          folder, full: true, checks: [{ label: 'Tests', command: 'npm test' }],
          workers, measureWorkers: true, suiteMinutes: 30,
          onCheck: () => { commandStart = performance.now() },
          onLine: chunk => { log.write(chunk + '\n') },
          onFinished: (_, duration, _output, _failed, _load, _namespace, metrics) => {
            commandEnd = performance.now()
            fullSuiteMs = duration
            effectiveWorkers = metrics?.effectiveWorkers
          },
        })
        return {
          code, status: proof?.status, reservedWorkers: workers, effectiveWorkers,
          queueMs: Math.round(admitted - queued), fullSuiteMs,
          startMs: Math.round(commandStart - began), endMs: Math.round(commandEnd - began),
        }
      })
    } finally {
      log.end()
      await logDone
    }
  }))
  sampleLoad()
  const checks = jobs.map(job => job.status === 'fulfilled' ? job.value : { error: String(job.reason) })
  const [a, b] = checks
  const overlap = a && b && 'startMs' in a && 'startMs' in b && Math.max(a.startMs, b.startMs) < Math.min(a.endMs, b.endMs)
  const valid = overlap && checks.every(check => 'status' in check && check.status === 'passed' &&
    check.fullSuiteMs !== undefined && check.effectiveWorkers === check.reservedWorkers)
  const peakEffectiveWorkers = overlap && a?.effectiveWorkers && b?.effectiveWorkers
    ? a.effectiveWorkers + b.effectiveWorkers : null
  const passed = valid && peakEffectiveWorkers === budget
  console.log(JSON.stringify({
    revision, node: hostname(), platform: process.platform, nodeVersion: process.version,
    cores, budget, checkSlots: 2, loadStart, loadPeak, peakEffectiveWorkers,
    wallMs: Math.round(performance.now() - began), checks, passed,
  }))
  if (!passed) process.exitCode = 1
} finally {
  clearInterval(monitor)
}
```

</details>

## Affected-test pilot

The Runtime merger starts in shadow mode by default. On a fresh local solo merge check, an edit limited to the existing standalone files in `src/main/core/affected-tests.ts` runs the full suite first and then the selected files. Docs-only changes continue through full checks and are excluded from the timing and miss comparison. Source, shared configuration, dependencies, tooling, additions, deletions and unknown paths also retain full checks.

Summarize `merge.affected_tests` by candidate tree and attempt. Count a shadow miss when the selection passes and the full suite fails, and report selected wall times separately. Treat timeouts and interrupted full suites as incomplete pairs. The two-file selection took 0.43s locally including npm and runner startup. Production shadow comparisons and the observed miss count are pending. At 60s for selection, the November 23 baseline implies approximately 211s saved per eligible fresh run before scheduled-run cost.

The GitHub Actions workflow runs typecheck and the full suite on main every six hours. Failed jobs show an error in Actions and use GitHub's workflow failure notifications. After reviewing paired shadow samples, opt in on the Runtime merger with `PERKOS_AFFECTED_TESTS=enforce`. Typecheck still gates the run. Selection requires the latest scheduled run to have completed successfully on the exact main base within eight hours. Missing, stale, mismatched, red or in-progress results retain the full suite. A failing or timed-out selection also runs the full suite. Selected passes are separate journal evidence and never populate the full-suite cache. Set `PERKOS_AFFECTED_TESTS=off` to stop the pilot.
