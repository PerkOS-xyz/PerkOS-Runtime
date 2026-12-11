# Measure local inference by Desk workload

Run this against an already running local OpenAI-compatible endpoint. Use the actual engine build, model, configured context and quantization so runs can be compared. The engine must listen on loopback and stream visible content. If the endpoint requires authentication, provide its local token through `PERKOS_BENCH_TOKEN`.

```sh
node scripts/measure-local-inference.mjs \
  --endpoint http://127.0.0.1:8080/v1 --model MODEL --engine BUILD \
  --pid ENGINE_PID --desk-suite --context 32768 --quantization Q4_K_M
```

The Desk suite warms up once and then runs a fixed Development edit, Support triage and Operations ordering. Each result includes exact-answer success, time to first visible content, total request time and token counts when the endpoint provides them. The reported completion tokens per second use total request time and the endpoint’s own token accounting.

With an engine PID, macOS and Linux report the engine process’s resident memory before and during the suite. This measures process RSS. For GPU memory, power, concurrent workloads and desktop overhead, collect separate measurements on the test computer. A successful fixture run establishes the result for that run and configuration. Repeat on the same hardware and model before comparing medians or tails.

Omit `--desk-suite` to run the original single case. The command emits JSON and exits with code 1 if an answer differs from the expected result, even if the endpoint returned a successful response.
