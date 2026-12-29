# Architecture

How open-vox turns an OpenCode V2 session event into speech, how the persistent
Kokoro worker owns its models, and how the sidebar talks to the server plugin.
For installation and everyday use, see the [README](../README.md).

## How it works

1. `src/opencode-v2.ts` subscribes only to the session events it handles and
   ignores events from another directory or workspace. OpenCode 2.6.7 sends the
   execution events without a location, so those are accepted only for a session
   proven to be in this directory (by a located event of that session or, once
   per session, by `session.get`); if that cannot be proven, nothing is narrated.
   A response is considered final only on `session.execution.succeeded`, and only
   the assistant message of that execution's latest step is a candidate; failed or
   interrupted executions narrate nothing. If the turn contains injected or unknown
   message kinds (system, synthetic, shell, compaction, location switches and
   similar), it fails closed and narrates nothing. Repeated or replayed events and
   reconnects never narrate the same message twice.
2. `src/plugin.ts` admits automatic narration only after a fresh user turn is
   observed. Separately, sidebar discovery may read bounded persisted history for
   explicit Speak/Repeat eligibility. Historical responses never autoplay, including
   after service re-enabling or Pause/Resume.
3. `src/final-response.ts` accepts a message only when it is a root-session
   assistant reply with `finish: "stop"`, a completion time, no error, no
   summary flag, and permitted text. Tool turns, errors, aborts, compaction,
   child sessions and malformed data are rejected.
4. `src/markdown-narration.ts` builds a bounded derived structural plan from
   Markdown; deterministic policies and optional pinned local token classification
   resolve pronunciation. Piper/SAPI use a reduced flattened text representation.
5. Engines, re-chosen on every utterance (`auto` order below):
   - `src/kokoro-engine.ts` + `src/narration-worker.ts` + `scripts/narration_worker.py`: [Kokoro](https://github.com/thewh1teagle/kokoro-onnx)
      (82M ONNX model, CUDA when usable or CPU).
   - `src/piper-engine.ts`: [Piper](https://github.com/rhasspy/piper) voices
     (`es_MX-claude-high`, `en_US-lessac-high`).
   - Windows SAPI voices as the last resort.
6. `src/speech-sink.ts` queues messages serially. A new user turn, a session
   error stops the current speech; pausing freezes the playing audio and
   cancels queued and in-flight synthesis (see Pause in the
   [Sidebar block](../README.md#sidebar-block)). The pause flag is
   held in memory by each plugin instance and changes only through the control
   channel.
7. `src/player.ts` + `scripts/player.ps1` play the cached audio through one
   persistent `powershell.exe -STA` host (WPF `MediaPlayer`) per plugin
   instance, started on the first narration and stopped when idle. If the host
   cannot start or fails, that playback falls back to the one-shot
   `SoundPlayer` path.
8. `src/config.ts` is the shared settings file used by the plugin, the CLI and
   the sidebar block.

## Persistent narration model ownership

The default Kokoro engine starts one private Python worker lazily per plugin instance,
not per chat session. Sequential requests reuse loaded models/tokenizers over bounded
UTF-8 NDJSON pipes. Plans, text, synthesized results and blended styles are not cached
between requests. The one-shot `scripts/kokoro_say.py` helper remains available unchanged.

| Event | Worker behavior |
|-------|-----------------|
| Voice, speed or tone changes | New request settings; unchanged idle models stay loaded |
| Interpreter, backend, asset stamps or output-root changes | Retire the old generation before starting another |
| Queued session cancellation/deletion | Remove that session's queued jobs; preserve other sessions' queue entries |
| Active synthesis cancellation or Pause | Kill only this instance's worker; the next admitted request reloads |
| Off, disposal or five minutes idle | Retire the owned worker, including when no request is active |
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

Import-stall fix and recorded CPU acceptance timings:
[Persistent worker acceptance evidence](benchmarks-and-acceptance.md#persistent-worker-acceptance-evidence).

Low-level persistent synthesis callers must supply a new UUID-named WAV or an empty
exclusive UUID placeholder in a caller-owned output directory and dispose the engine
in `finally`. The older benchmark's TypeScript engine leg does not follow this lifetime
contract; preserve its reports, but do not use that leg as persistent-worker acceptance.

How each worker selects CPU or CUDA before loading models:
[Pre-load runtime device selection](gpu-runtime.md#pre-load-runtime-device-selection).

## Sidebar command channel and audio storage

Speak, Repeat and Pause travel as correlated, metadata-only commands over the
`open-vox` plugin RPC (`src/rpc.ts`): the sidebar calls its `command` method and the
server answers with `command` events. Instance nonce, session, request
identity and expiry guard replay on the server. Speak/Repeat also validate the
latest message identity; Repeat checks the audio revision. Pause sends an explicit
`pause` or `resume` action, never a toggle; the
nonce is routing metadata, not an authentication secret. Other attached clients
ignore unmatched challenges. No transient commands are written into shared settings.

Audio is held under the isolated temporary `open-vox-audio-v1` namespace, not
alongside models/settings. Dead-owner cleanup only recognizes its own directory
format and skips live/reused PIDs, unknown access state and symlinks/junctions.
Cached audio is local sensitive content, not an encrypted archive or history.
