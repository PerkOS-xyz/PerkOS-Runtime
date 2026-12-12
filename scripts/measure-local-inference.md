# Measure local inference by Desk workload

Run this against an already running local OpenAI-compatible endpoint. Use the actual engine build, model, configured context and quantization so runs can be compared. The engine must listen on loopback and stream visible content. If the endpoint requires authentication, provide its local token through `PERKOS_BENCH_TOKEN`.

```sh
node scripts/measure-local-inference.mjs \
  --endpoint http://127.0.0.1:8080/v1 --model MODEL --engine BUILD \
  --pid ENGINE_PID --desk-suite --context 32768 --quantization Q4_K_M \
  --require-model-identity
```

The Desk suite warms up once and then runs a fixed Development edit, Support triage and Operations ordering. Each result includes exact-answer success, time to first visible content, total request time and token counts when the endpoint provides them. The reported completion tokens per second use total request time and the endpoint’s own token accounting.

Use `--require-model-identity` for comparable runs. The JSON `model` is the requested model. Each warmup and sample lists the distinct `reportedModels` from its stream. The run has `modelIdentity.status` of `matched` when every request reports the same ID and that ID matches the expected ID. The expected ID defaults to `--model`. If the endpoint maps a request alias to a different canonical ID, set `--expected-reported-model ID` to that known ID.

A run with `unreported` identity received no model IDs. `partial` means only some requests reported the matching ID. Both statuses exit with code 1 in strict mode. `mismatch`, `inconsistent` and `invalid` always exit with code 1 after emitting JSON. Model IDs describe what the endpoint reported. Verify the model weights or their checksum separately when comparing runs.

With an engine PID, macOS and Linux report the engine process’s resident memory before and during the suite. The script also reports total user and system CPU time for that process in milliseconds under `processCpuTimeMs`. Both measures cover the interval from after warmup through the last response. CPU time includes all threads in the selected process and can exceed elapsed time. It excludes child processes. For GPU memory, power, concurrent workloads and desktop overhead, collect separate measurements on the test computer.

Linux reads CPU ticks and RSS from an open `/proc/PID/stat` descriptor. It uses `getconf` for clock ticks and page size. macOS reads CPU time from `ps` and uses the start time to check process identity. Its baseline process must be at least two seconds old because `ps` prints the start time in whole seconds. A missing sample, a changed process identity or a declining CPU counter leaves the CPU result `null`. On Windows both process measurements are `null`.

A successful fixture run establishes the result for that run and configuration. Repeat on the same hardware and model before comparing medians or tails.

Omit `--desk-suite` to run the original single case. The command emits JSON and exits with code 1 if an answer differs from the expected result, even if the endpoint returned a successful response.
