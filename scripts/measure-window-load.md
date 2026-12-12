# Compare window CPU use

Build the checkout whose renderer you are testing. Use the same viewport, fixture, display setup and session on a quiet host. Keep the benchmark window unobstructed and avoid switching focus during the run. It will minimize, restore and hide itself.

```sh
npm run build
npm run shot -- --view home --size 1280x800 --chat closed --measure-window 30 --out /tmp/runtime-window-load.json
```

The shot launcher creates and removes a temporary Electron profile. It runs the built renderer with synthetic fixture data and default background throttling. The renderer has no live Runtime core, projects, links or agent requests. The tool visits visible, minimized and hidden in that order, first at rest and then with a small DOM marker moved by `requestAnimationFrame`. Each interval starts after a brief settle and records the observed native and document state at both ends. State transitions during a sample invalidate it. A visible sample also requires the native window and its visible document to have focus at both ends. A native window can remain minimized while its document still reports visible. The report records that mismatch separately so it can reveal missing background throttling. The report includes the checkout commit, tracked-edit status, compiled renderer fingerprint, desktop platform, Electron and Node versions, viewport, fixture options and elapsed time for each interval.

The CPU values are process CPU seconds divided by elapsed seconds. 100% means one logical core. The GPU-process column is CPU spent by the graphics process. Missing metrics are null. An interval with 10% or more of host CPU attributed to other activity is flagged as non-comparable. That estimate subtracts the measured Electron processes from total host CPU. Known concurrent work must be marked even when the average is low. Add `--contended "verification suite running"` if collecting a diagnostic during contention. The report is still written and the command exits with status 2.

For a before-and-after check, build each revision independently and write each result to a different path. Compare the same fixture, dimensions, workload and phase with `cpuComparable` true on both reports. `backgroundDifferences` gives percentage-point changes from each visible phase. Treat an incomplete desktop run or an unavailable metric as missing evidence.

On macOS, add `--sample-macos-gpu` to read the system-wide `IOAccelerator` device utilization counter inside each interval. Each probe accepts a single counter between 0 and 100. The report averages at least two valid readings from three scheduled probes, records the valid reading count, and leaves utilization null when the platform or counter is unavailable. GPU utilization includes desktop compositing and other apps. Use the same flag and hardware in both reports, and compare phases with stable windows and no known competing workload.
