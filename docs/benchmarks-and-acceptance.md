# Benchmarks and acceptance

Maintainer tools and recorded evidence for the persistent Kokoro worker and the
CPU vs GPU runtime. None of these runs are part of `bun test`. Worker design is in
[Architecture › Persistent narration model ownership](architecture.md#persistent-narration-model-ownership).

## Persistent transport acceptance (no playback)

The separate harness exercises the default Kokoro engine, private Python transport,
Markdown planning, speech queue and real owned-cache promotion. Only the WAV player
is replaced with a no-op. It injects CPU/ONNX or CUDA13/ONNX settings in memory;
it never writes configuration, provisions assets or bypasses GPU readiness checks.

Run only after explicitly approving local inference, from the repository root.
Each output must be a **fresh direct child** of the existing approved
`C:\Users\pc\AppData\Local\Temp\opencode` directory:

```powershell
bun tools/bench_persistent.ts --profile cpu --requests 3 --no-playback --out C:\Users\pc\AppData\Local\Temp\opencode\persistent-cpu-20261017-run1
bun tools/bench_persistent.ts --profile cuda13 --requests 3 --no-playback --out C:\Users\pc\AppData\Local\Temp\opencode\persistent-cuda13-20261017-run1
```

Use a new suffix if a destination exists. Forecast: **1–3 minutes per profile**,
hardware/readiness dependent, not a measurement. Two independently owned model sets
can coexist; cancellation/restart constructs a third generation over the run. RAM
and VRAM costs multiply per concurrent instance; the harness does not measure an
exact memory peak. This is not the historical 34-minute benchmark.

`summary.json` contains bounded synthetic-input character/word counts, complete
integer PCM frame/duration/byte metrics, elapsed time, actual device codes, worker
owner/PID/generation/request IDs and counters. First timing begins before engine
construction; later timings include normal admission, transport, validation and
cache promotion. No source text, raw plans, model paths or exception prose are
recorded. WAVs use cache-owned UUID names beneath the output and are disposed after
verification. Failed acceptance writes a partial summary and returns nonzero;
owned cleanup is attempted on every path.

Acceptance checks distinct sequential requests and sessions, one warm generation,
Repeat without inference, interleaved independent instances, owned active
cancellation, deletion preserving another queued session, restart without replay,
Off and idle-worker disposal. `--idle-ms 1000` optionally tests expiry with an
explicit test override (1000–60000 ms); without it the production five-minute
timeout is covered only by mocked tests, not a five-minute benchmark wait.

Counter semantics: `kokoroLoads` counts a successful returned Kokoro/session load;
`detectorBuilds` counts detector objects, **not** lazy LID loads. `lidLoads` and
`tokenizerLoads` count the successful lazy `_runtime` transition. `kokoroCreates`,
`kokoroRuns` and `lidRuns` count actual delegated instance-method entries, including
calls that subsequently fail. These are not accepted-request counts or native
constructor-attempt counts (including failed accelerator fallback attempts).
Unsupported instrumentation is `null` and fails real load-reuse acceptance, never
silently becoming proof. Counters reset with each generation; snapshots contain
detached read-only values, not mutable process/controller handles.

The harness and telemetry are mocked-test verified only until a separate runtime
executor runs these commands. Synthetic child pipe EOF is tested without models;
forced host death during GPU bootstrap or a GIL-holding native hang remains unproved.
The older benchmark's TypeScript engine leg uses unsupported non-UUID outputs and
omits engine disposal; do not use it as persistent-worker acceptance evidence.
Existing benchmark files and historical results are unchanged.

## Persistent worker acceptance results

The real CPU import/ready/EOF
regression and one production-transport CPU acceptance run passed. Its first three
different requests took 3010, 784 and 810 ms with one model/tokenizer load per generation;
two-instance isolation, owned cancellation/restart, Repeat and shutdown also passed.
These are descriptive timings, not a statistical comparison. GPU acceptance, real
five-minute idle expiry and memory-release measurements remain pending. Historical failed
reader/native-pipe evidence is preserved in the [task document](../odd/tasks/persistent-narration-worker.md).

## CPU vs GPU benchmark (maintainers)

For the current runtime, `tools/bench_latency.ts` measures five synthetic Spanish
texts of 100, 300, 600, 900 and 1200 characters, three times each. Run each
profile separately, with a fresh direct child of the approved scratch root:

```powershell
bun tools/bench_latency.ts --profile cpu --requests 3 --no-playback --out C:\Users\pc\AppData\Local\Temp\opencode\latency-cpu-run1
bun tools/bench_latency.ts --profile cuda13 --requests 3 --no-playback --out C:\Users\pc\AppData\Local\Temp\opencode\latency-gpu-run1
```

The first result includes worker startup; all others reuse the same worker and
are not independent cold runs. Each result records the actual model devices and
`requestedDeviceUsed`: a CUDA profile that falls back to CPU must not be reported
as a GPU measurement. The tool exercises the real queue and WAV cache but does
not play audio, measure interface latency, or prove GPU placement of every node.
It uses the configured runtime selector with ONNX requested and its normal fallback;
it does not change settings. Each run writes a summary under its output directory.
`planMs` measures plan creation; `sinkStats` reports preparation plus queue,
synthesis and time to playback request. `sampledMilestones` polls existing worker
state roughly every 2 ms and `sampledIntervals` subtracts consecutive observed
milestones. Sampling can miss or delay milestones; an interval spanning omitted
stages combines their costs. The split CPU resolver runs before the GPU worker
receives a request, so that delay also includes host and transport work. The
synthesis interval combines phonemization, model calls, WAV writing and response
handling; it does not measure those stages individually. No physical playback or
end-to-end UI latency is measured.

`tools/bench_runtime.py` times each narration step (start-up, LID load and inference, Kokoro load, phonemization,
inference, WAV write) per profile with explicit interpreters, cold per process and warm in process, using synthetic text
only. It never changes `runtimeProfile` or any config, and never plays audio. Start with `--preflight` and `--dry-run`,
then run it with `--out` under `%LOCALAPPDATA%\Temp\opencode`; `tools/bench_report.py` turns the raw JSON into a
Markdown report and a CSV. Reports contain counts and durations, never text.

The report separates instrumented cold totals, unmodified Python production-worker wall time, and real
`defaultKokoroEngine.synthesizePlan` synthesis-only timing (inside Bun plus parent wall). Engine settings are injected
in memory: ONNX, CPU or CUDA13, fixed voices/speed, no config writes or playback. The shared real TypeScript planner
runs before these measurements; engine timing is not whole-UI latency. `--engine-reps` and `--prod-reps` default to 1
(preliminary), versus 5 cold repetitions and 10 timed warm iterations. Use fresh output directories for each run.
Every run, including each warm iteration, must report the requested device for both LID and Kokoro; missing or mismatched
evidence is retained for audit but excluded from comparisons. CUDA + CPU registered providers do not imply all-node CUDA
placement. Process peak memory is unavailable because the Windows venv launcher is not the inference process; old numeric
launcher peaks are ignored. GPU before/after memory is a coarse global delta, not a workload peak. Signed `untimed_worker`
and `unattributed` residuals reconcile cold exclusive timings with parent wall; per-step medians need not sum to median totals.
