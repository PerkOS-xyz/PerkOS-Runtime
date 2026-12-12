Run `node scripts/measure-node-load.cjs` on a quiet Mac, with builds and tests stopped. The script runs an idle baseline and the real `NodeLoadSampler` separately for 32 seconds each, with its normal two-second timer, OS snapshots, history maintenance, and four real cached `sysctl` calls. It checks that at least 16 samples were collected.

`/usr/bin/time -p` measures user and system CPU for each process and its waited-for children, so spawning `sysctl` is included. Percentages use one core as 100%. Startup CPU is included while the denominator is only 32 seconds: the sampler run's total must stay below 1%, even before subtracting the baseline. This intentionally avoids relying on a noisy difference between two small measurements.

Add `--electron` in a desktop session to include the real `app.getAppMetrics()` callback, without opening a window. The Node mode measures the sampler without this callback. Both modes use zero active work, as appropriate for an idle application. The report records the host's observed CPU load, the number of metrics and sysctl calls, and sysctl failures (which exercise the real fallback path).

Results and raw timing logs go to `.perkos/proof/node-load-cost/`, outside the change. A desktop measurement is needed to cover successful macOS memory reads and Electron metrics when the agent sandbox blocks those facilities. This is an explicit benchmark rather than a wall-clock assertion in the test suite, where concurrent tests would distort the measurement.

`passed` requires Electron metrics, successful memory reads, and an observed host CPU below 10% busy as well as a sampler cost below 1%. Node-only or busy-host runs are incomplete and exit unsuccessfully even if `samplerBelowOnePercent` is true; they do not establish an upper bound for the complete sampler.

## Compare desktop states

The desktop journal’s `node.load` entry includes `windowState` with `visible`, `minimized`, `hidden` or `no-window`. Compare intervals that remain in the same state for a full journal window. Use `runningAgents` and the task’s run history to distinguish visible idle from active work. The `main`, `window` and `gpu` fields report CPU and resident memory for those processes. The GPU process’s CPU time is a process measurement. Record GPU utilization or power separately with a hardware counter when available.

`electronProcessCpu` records renderer and GPU process CPU over the actual elapsed time between the process snapshots used by consecutive journal entries. Each CPU value remains unknown on the first interval, when the counter is unavailable, or when its process set changes. Performance reports these measurements separately from the latest short CPU readings and includes the valid sample counts and interval duration.

Capture the app-closed host baseline with an external sampler on the same machine. `no-window` means Runtime is still running. Record the model, context, engine and node load for active runs, and sample the engine separately for its process RSS. Keep all configurations and sample counts with the comparisons.
