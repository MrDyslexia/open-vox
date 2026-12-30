# Architecture

Internal design of the open-vox V1 plugin: the narration pipeline, how the Kokoro
worker owns its models, how each worker picks CPU or CUDA, and how the sidebar
talks to the plugin. For usage, see the [README](../README.md).

## How it works

1. `src/plugin.ts` admits automatic narration only after a fresh user turn is
   observed. Separately, sidebar discovery may read bounded persisted history for
   explicit Speak/Repeat eligibility. Historical responses never autoplay, including
   after service re-enabling or Pause/Resume.
2. `src/final-response.ts` accepts a message only when it is a root-session
   assistant reply with `finish: "stop"`, a completion time, no error, no
   summary flag, and permitted text. Tool turns, errors, aborts, compaction,
   child sessions and malformed data are rejected.
3. `src/markdown-narration.ts` builds a bounded derived structural plan from
   Markdown; deterministic policies and optional pinned local token classification
   resolve pronunciation. Piper/SAPI use a reduced flattened text representation.
4. Engines, re-chosen on every utterance (`auto` order below):
   - `src/kokoro-engine.ts` + `src/narration-worker.ts` + `scripts/narration_worker.py`: [Kokoro](https://github.com/thewh1teagle/kokoro-onnx)
      (82M ONNX model, CUDA when usable or CPU).
   - `src/piper-engine.ts`: [Piper](https://github.com/rhasspy/piper) voices
     (`es_MX-claude-high`, `en_US-lessac-high`).
   - Windows SAPI voices as the last resort.
5. `src/speech-sink.ts` queues messages serially. A new user turn, a session
   error stops the current speech; pausing freezes the playing audio and
   cancels queued and in-flight synthesis (see Pause in the
   [Sidebar block](../README.md#sidebar-block)). The pause flag is
   held in memory by each plugin instance, changes only through the control
   channel, and is mirrored with Off/On and the playback rate to
   `runtime-state.json` (`src/runtime-state.ts`) so a new instance restores the
   last session's values; instances do not sync live.
6. `src/player.ts` + `scripts/player.ps1` play the cached audio through one
   persistent `powershell.exe -STA` host (WPF `MediaPlayer`) per plugin
   instance, started on the first narration and stopped when idle. If the host
   cannot start or fails, that playback falls back to the one-shot
   `SoundPlayer` path.
7. `src/config.ts` is the shared settings file used by the plugin, the CLI and
   the sidebar block.

## Persistent narration model ownership

The default Kokoro engine starts one private Python worker per plugin instance, not per chat
session. A silent warm-up synthesis runs in the background when the plugin loads, so the first
response does not pay the cold start; the warm-up is never promoted to the cache nor played, and
a narration that arrives during it simply queues behind it. Sequential requests reuse loaded models/tokenizers over bounded
UTF-8 NDJSON pipes. Plans, text, synthesized results and blended styles are not cached
between requests. The one-shot `scripts/kokoro_say.py` helper remains available unchanged.

| Event | Worker behavior |
|-------|-----------------|
| Voice, speed or tone changes | New request settings; unchanged idle models stay loaded |
| Interpreter, backend, asset stamps or output-root changes | Retire the old generation before starting another |
| Queued session cancellation/deletion | Remove that session's queued jobs; preserve other sessions' queue entries |
| Active synthesis cancellation or Pause | Kill only this instance's worker; the next admitted request reloads |
| Off, disposal or 45 minutes idle | Retire the owned workers, including when no request is active |
| OpenCode exits (even abruptly) | The private stdin pipe closes and each worker exits on EOF |
| Crash, deadline or protocol fault | Fail without inference replay; wait for child close before releasing output holds |

Other OpenCode instances have independent controllers, pipes and model memory. There
is no shared daemon, port, registry or cross-instance cancellation. Concurrent instances
therefore multiply RAM/VRAM use and may still contend for the same hardware. Repeat
plays the retained WAV without another synthesis request.

Startup and each sent request have 120-second transport bounds. Shutdown attempts a
second owned-process kill after three seconds; disposal reports failure if close is not
observed, rather than pretending a partial writer has exited. Startup emits `imports`,
imports required SDK libraries serially under stdout redirection, starts the stdin EOF
reader, then probes runtime and constructs/loads models. Preimport constructs no local
model, tokenizer or session; ONNX/direct Kokoro does not import Torch. Optional LID
dependency absence retains degraded detection behavior. EOF monitoring covers session
loading and inference after imports, not the import phase. Explicit cancellation/disposal
still terminates the owned child. Forced-host-death cleanup during imports/native hangs
is not guaranteed; GPU preflight also precedes the monitor, and GIL-holding native code
may delay it. There is **no all-time orphan guarantee**.

The Windows reader-first NumPy import stall is corrected by SDK preimport, not a native
pipe replacement or moving model loading before monitoring. Acceptance results and the
pending GPU/idle/memory measurements are recorded in
[Benchmarks and acceptance › Persistent worker acceptance results](benchmarks-and-acceptance.md#persistent-worker-acceptance-results).

Low-level persistent synthesis callers must supply a new UUID-named WAV or an empty
exclusive UUID placeholder in a caller-owned output directory and dispose the engine
in `finally`. The older benchmark's TypeScript engine leg does not follow this lifetime
contract; preserve its reports, but do not use that leg as persistent-worker acceptance.

## Pre-load runtime device selection

Each Python worker probes capabilities before loading the decision model or
Kokoro. ONNX uses CUDA only when the worker's runtime advertises CUDA and a
bounded, model-free driver probe finds a CUDA device. Otherwise it explicitly
requests CPU. Torch checks `torch.cuda.is_available()` before loading FP32
weights and places the model and input tensors on the same selected device.
Direct and planned Kokoro calls both receive an explicit file-backed ONNX session;
the library's `ONNX_PROVIDER` environment override does not control selection.

Each model has an independent outcome. A recognized CUDA initialization failure
allows at most one fresh CPU initialization; a session that silently registers
only CPU is reported as CPU without loading it again. Invalid assets/graphs are
not treated as accelerator failures. Inference-time session fallback is disabled:
there is no automatic inference retry or duplicate synthesis.

Planned narration keeps the existing JSON diagnostics envelope and adds only
`kokoro-onnx-provider-cpu|cuda`, `lid-onnx-provider-cpu|cuda`, or
`lid-torch-device-cpu|cuda` codes for successfully initialized models. Provider
codes describe registered providers, **not proof that every graph node runs on
GPU**. Direct calls report only Kokoro's bounded diagnostic envelope. No exception text, model
paths or source prose is added to these diagnostics.

The CPU default and the optional CUDA13 profile are described in the README under
[GPU (optional CUDA13 runtime)](../README.md#gpu-optional-cuda13-runtime).

## Sidebar control channel and audio storage

Speak, Repeat and Pause use correlated, metadata-only `tui.command.execute` events sent
through the attached SDK client's `tui.publish`. Instance nonce, session, request
identity and expiry guard replay on the server. Speak/Repeat also validate the
latest message identity; Repeat checks the audio revision. Pause sends an explicit
`pause` or `resume` action, never a toggle; the
nonce is routing metadata, not an authentication secret. Other attached clients
ignore unmatched challenges. No transient commands are written into shared settings.

Audio is held under the isolated temporary `open-vox-audio-v1` namespace, not
alongside models/settings. Dead-owner cleanup only recognizes its own directory
format and skips live/reused PIDs, unknown access state and symlinks/junctions.
Cached audio is local sensitive content, not an encrypted archive or history.
