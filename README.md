# Open-Vox

An OpenCode plugin that reads the agent's final answer aloud. Windows-first and
local-only: neural voices run on your machine (Kokoro, then Piper), with the
built-in Windows voices as a fallback. No cloud service and no sherpa-onnx.

## OpenCode versions and branches

**This branch is for OpenCode V1** (`opencode-ai` 1.x, plugin API
`@opencode-ai/plugin`). Using OpenCode V2? Go to the
[`opencode-v2` line](https://github.com/MrDyslexia/open-vox/tree/opencode-v2#readme).

| Branch | OpenCode | Plugin API |
| --- | --- | --- |
| `main` | V1 (`opencode-ai` 1.x) | `@opencode-ai/plugin` |
| `opencode-v2` | V2 (`@opencode/cli` 2.x) | `@opencode/plugin` |

The two lines never merge into each other. Cut work branches from the line you
target (`feat/v1-*` from `main`, `feat/v2-*` from `opencode-v2`) and open the
pull request against that same line. Fixes to the shared core (Kokoro, narration,
GPU runtime) move between lines with `git cherry-pick`. The `line-guard` check
fails any pull request that crosses the lines.

## Quick start

```powershell
bun install --ignore-scripts
bun link                      # makes the `open-vox` command available globally
open-vox setup kokoro         # venv + model download (about 340 MB)
open-vox install              # registers the plugin and the sidebar block
open-vox doctor               # checks everything
```

Then restart OpenCode. Requirements: Windows, [Bun](https://bun.sh), and Python 3
(only for `setup kokoro`).

## Terminal commands

Settings live in `%LOCALAPPDATA%\open-vox\config.json` and apply immediately, with
no restart, even while OpenCode is running.

| Command | What it does |
| --- | --- |
| `open-vox install [--no-tui]` | Register the plugin and the sidebar block in OpenCode |
| `open-vox uninstall` | Remove both (settings and downloaded voices are kept) |
| `open-vox setup kokoro\|piper` | Download a local neural voice engine |
| `open-vox setup narration` | Explicitly prepare pinned contextual ES/EN detection in a separate CPU environment |
| `open-vox setup narration-onnx --lid-source <dir>` | Explicitly provision the inactive standalone ONNX FP32 detector from a local model directory (does not activate it) |
| `open-vox doctor` / `status` | Check the installation / show current settings |
| `open-vox voices` | List the voices (`*` marks the current ones) |
| `open-vox voice <id>` | Change the voice, e.g. `voice em_alex`, `voice bm_george` |
| `open-vox tone` / `tone es` / `tone en` | Show both tone settings or the selected language |
| `open-vox tone es am_onyx 0.75` | Set an experimental Kokoro tone donor and weight for Spanish |
| `open-vox tone es off` | Clear the Spanish donor and reset its weight to zero |
| `open-vox speed <0.5-2>` | Speaking speed |
| `open-vox engine auto\|kokoro\|piper\|sapi` | Speech engine |
| `open-vox language es\|en` | Set the narration base language; preserve both voice slots |
| `open-vox narrate-questions [on\|off]` | Speak OpenCode questions mid-turn: the question plus only the option names, never descriptions (default on) |
| `open-vox permission-sound [on\|off]` | Play a short system sound when OpenCode asks for a permission instead of reading it (default on) |
| `open-vox say <text>` | Speak a test sentence with the current settings |
| `open-vox config path\|show\|reset` | Inspect or reset the settings file |

Pause is no longer a terminal command. `open-vox pause`, `resume` and `toggle` were
removed and now fail as unknown commands; use the **Pause** button in the sidebar.
An old `paused` entry in `config.json` is ignored and dropped on the next write.

## Voices and tone

Defaults: Spanish `em_alex`, English `af_heart`. Voices whose id starts with `b`
(for example `bm_george`) are British and use British phonemes automatically.

`em_blocktype` is a custom Spanish male voice bundled with open-vox (see
[`resources/voices`](resources/voices/README.md)). `open-vox setup kokoro` adds it to your
voices pack, including on an existing install: re-run the command to receive it, then
`open-vox voice em_blocktype`.

### Experimental Kokoro tone blend

Tone is **off by default** for both languages (`toneVoice` is empty and `toneWeight`
is zero). A donor from any voice in `open-vox voices` can interpolate the prosody
half of the style vector without replacing the base voice's timbre half. Weights
must be finite numbers from 0 to 1; each language setting preserves the other.
`config reset` restores both to off. `am_onyx` at `0.75` is a suggested experimental
preset, not an enabled default or a listening-qualified JARVIS voice.

Blend weight is style interpolation; `speed` is a separate synthesis rate control.
They are not physically orthogonal: the blend can also change duration. The
phonemizer language still follows the base voice, not the donor, but this does not
guarantee that the donor embedding leaves perceived accent unchanged.

Tone applies only to **Kokoro planned narration**, including the plugin and `say`.
Piper/SAPI and direct text calls to the low-level Kokoro engine do not blend; the
TypeScript engine emits no tone flags for that direct route. New utterances sample
the persisted settings; Repeat keeps the previously generated WAV. No new tone
environment overrides are provided, and the downloaded voice pack is not modified.

From this checkout, use `bun run src/cli.ts tone` (the package executable maps
`open-vox` to `src/cli.ts`); no global link or plugin reinstall is needed to invoke
the CLI. Setting a donor explicitly changes the persisted profile, so leave it off
until you choose to audition the preset.

## Contextual pronunciation (explicit setup)

Kokoro speech availability and contextual pronunciation readiness are separate.
For full local contextual ES/EN detection, first install Kokoro using the existing
setup command, then explicitly run:

```powershell
open-vox setup narration
open-vox doctor
open-vox language es
```

This operation creates `%LOCALAPPDATA%\open-vox\pn-venv`, installs pinned CPU
dependencies, and downloads **712,465,856 bytes** of model/config/tokenizer assets
(weights: **711,469,178 bytes**, about 711 MB). Allow approximately **2 GB total**
for the model and environment; this is a forecast, not measured combined setup
size, and wheel/cache/Python requirements vary. Torch comes only from PyTorch's
CPU index; other packages come from anonymous PyPI. Python must have compatible
64-bit Windows binary wheels. Combined managed installation/inference has not yet
been validated; the command's dependency probe does not certify model compatibility
or speech quality.

Existing `kokoro-venv`, ONNX model and voices are reused without modification.
Missing Kokoro assets produce an instruction to run `setup kokoro`, not a hidden
large download. Existing engine setup remains unchanged; narration is never
downloaded by ordinary speech, engine setup, or availability checks.

The approved model is `sagorsarker/codeswitch-spaeng-lid-lince`, pinned at
`66d0e899b3fcf70d8727e4521c7a9c3f7a1fa73c`, under
`<app-home>/lid/codeswitch-spaeng-lid-lince/<revision>`. The bundled
[`resources/lid-model.json`](resources/lid-model.json) records the exact file sizes
and SHA256 hashes. Setup verifies each staged file before exclusive publication;
invalid existing files are preserved and reported, never silently overwritten.
Only owned staging files are cleaned. A failed setup has no new readiness record.
For an integrity error, inspect the reported managed directory manually before
retrying; do not uninstall or alter your existing Kokoro environment.

### Standalone ONNX detector (explicit, local source, inactive)

```powershell
open-vox setup narration-onnx --lid-source <reference-assets>
open-vox doctor
```

This separate path provisions the ONNX FP32 export of the same detector without
torch or transformers. `--lid-source` is required: a local directory holding
`model.onnx` (about **709 MB**) and `tokenizer/*`. Nothing is downloaded for the
model; every file is verified by size and sha256 against
[`resources/lid-model-onnx-fp32.json`](resources/lid-model-onnx-fp32.json), staged,
re-verified and published exclusively under `<app-home>\lid-onnx\...`. Only five
pinned packages (`kokoro-onnx`, `onnxruntime`, `soundfile`, `numpy`, `tokenizers`)
are installed from anonymous PyPI, binary wheels only, into
`<app-home>\pn-onnx-venv`. The Torch environment (`pn-venv`), its model directory,
`kokoro-venv` and their markers are never touched. A missing or invalid source
fails with nothing written; the readiness record is written last.

This command does **not** activate the ONNX backend: narration still uses the
Torch detector. `open-vox doctor` shows a separate informational "Contextual
narration (ONNX)" line; an environment that was never provisioned is reported as
`INFO ... not provisioned` and never makes doctor fail.

Selecting the backend is an explicit, separate step:

```powershell
open-vox narration-backend           # show the current backend (default: torch)
open-vox narration-backend onnx      # refused unless the ONNX environment is ready
open-vox narration-backend torch     # always allowed
```

`onnx` is persisted only after the same readiness check `doctor` uses passes;
otherwise the command exits non-zero, changes nothing and points to
`open-vox setup narration-onnx --lid-source <dir>`. When `onnx` is selected, each
narration run uses one matching set: the ONNX interpreter, the ONNX manifest and
the managed ONNX model directory. If the ONNX environment later stops being ready,
speech falls back to the Torch set without failing and a single
`onnx-backend-unavailable` diagnostic is logged. Existing config files without the
setting keep using Torch.

### Derived text, limits and privacy

- The original response/history remains unchanged. Markdown becomes a separate
  bounded structural plan: headings, paragraphs, lists and quotes keep structure;
  inline technical units retain their meanings; code blocks/tables are omitted
  with announcements. Visible link labels/image alt text can be spoken; URLs,
  destinations and HTML are omitted conservatively. Malformed/unclosed HTML may
  suppress later prose rather than leak markup.
- Narration retains at most **4000 UTF16 units**, including announcements and
  numbering. Truncation is diagnosed; indivisible technical units and resolver
  expansion can fail explicitly instead of being cut. Each Kokoro inference is
  at most **510 raw phonemes**; adjacent language runs pack inside each block.
- One existing voice slot is selected from the configured base language and kept
  across the whole utterance. Language-specific G2P is not translation. Ambiguous,
  missing or unusable contextual evidence falls back conservatively; softmax scores
  are uncalibrated, and naturalness is not guaranteed.
- Settings changes apply to **new utterances**, including changes made while idle.
  Repeat replays the exact old cached WAV and does not reparse or run inference.
- Inference is local-only, existing-files-only, CUDA when usable or CPU otherwise,
  FP32 and safetensors-only for Torch, with remote
  code disabled. It verifies the bundled model hashes once before loading per
  synthesis, not per word. No private prose is sent to external inference services
  or written as a full persistent source trace by default; cached audio remains
  sensitive local content. Provisioning uses only anonymous public downloads.

`OPEN_VOX_HOME` optionally chooses a different managed app home. Runtime does not
scan scratch environments or model caches. The helper's optional `--lid-manifest`
transport argument defaults relative to its own checkout and cannot substitute a
different checkpoint/hash manifest. No new manual model-path setting is required.
Wire/source-range and lifecycle acceptance details: see
[Development › Task records](docs/development.md#task-records).

## GPU (optional CUDA13 runtime)

**Existing managed environments remain on CPU by default.** `runtimeProfile` is
`cpu` unless explicitly changed; the source LID backend default remains `torch`.
Optional CUDA13 provisioning is separate from ordinary setup and never changes
CPU Torch/ORT requirements. Kokoro runs in one persistent worker per plugin
instance (see [Persistent narration model ownership](docs/architecture.md#persistent-narration-model-ownership));
only the planned-narration LID step starts a one-shot CPU helper per utterance.
GPU latency, numerical parity and listening quality are not promised by setup.

How each worker picks CPU or CUDA before loading models is described in
[Architecture › Pre-load runtime device selection](docs/architecture.md#pre-load-runtime-device-selection).

### Optional managed CUDA13 profile (Windows CPython 3.13 AMD64)

Use this only after reviewing the source and approving package downloads and
offline inference. **Setup, qualification and activation are separate steps.**
No command below plays audio, reinstalls the plugin, migrates app data, downloads
models or rewrites the voice pack. Existing local Kokoro assets and a working
NVIDIA CUDA13-compatible driver are prerequisites; the full setup also needs the
local ONNX LID assets (`setup gpu --kokoro-only` does not).

**Rule: `cuda13` uses the GPU for every component whose own environment is
qualified.** Activating `cuda13` (`open-vox runtime-profile cuda13`) requires only
the qualified Kokoro GPU environment (`kokoro-gpu-venv`), with either LID backend:

| Backend / LID GPU env | Language detector (LID) | Kokoro |
| --- | --- | --- |
| `onnx`, `pn-onnx-gpu-venv` qualified | GPU (unchanged full profile) | GPU |
| `onnx`, LID GPU env not qualified | CPU ONNX (`gpu-profile-unavailable`) | GPU direct and planned (per-turn CPU ONNX resolution) |
| `torch`, Torch LID env ready | CPU Torch | GPU direct and planned (per-turn CPU Torch resolution) |
| `torch`, no Torch LID env | unavailable as on CPU (dictionary fallback) | GPU (direct and planned, in `kokoro-gpu-venv`) |

When Torch or CPU ONNX LID and Kokoro use different environments, planned
narration resolves the language in a per-turn CPU process, then sends the bounded,
validated envelope to the persistent Kokoro GPU worker. The Kokoro GPU environment
does not need Torch or LID packages, and the LID is never dropped to put Kokoro on
the GPU. Without a qualified Kokoro GPU environment, Kokoro stays on its CPU
environment with a bounded `gpu-profile-unavailable` diagnostic. This is a
change from the first CUDA13 profile, which required the `onnx` backend and BOTH
qualifications; with both qualified and `onnx` selected, behavior is unchanged.
Planned synthesis inside `kokoro-gpu-venv` is not exercised by `qualify_gpu.py`,
which qualifies direct Kokoro synthesis.

The sealed [wheel lock](resources/runtime-cuda13-windows.json) selects 38 wheels
for planned narration and 23 for direct Kokoro. Public PyPI metadata totals
2,637,405,298 compressed wheel bytes across both environments (~2.64 GB); installed
space and scratch usage are larger. Setup requires **at least 12 GiB free** and
refuses existing destinations, including partial/stale environments. It never
deletes or repairs them automatically. Review a failed destination manually;
do not move/rename venvs, copy readiness markers or remove CPU environments.

Run from the repository root in PowerShell. These are explicit provisioning
commands, **not part of the default test suite**:

```powershell
$voxHome = Join-Path $env:LOCALAPPDATA "open-vox"
$scratch = Join-Path $env:LOCALAPPDATA "Temp\opencode"
$env:OPEN_VOX_HOME = $voxHome
$env:OPEN_VOX_PYTHON = "C:\Users\pc\AppData\Local\Programs\Python\Python313\python.exe"
if (-not (Test-Path -LiteralPath $scratch -PathType Container)) { throw "Missing approved scratch directory" }
if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($voxHome)).AvailableFreeSpace -lt 12GB) { throw "Need 12 GiB free" }
foreach ($name in @("pn-onnx-gpu-venv", "kokoro-gpu-venv")) {
    if (Test-Path -LiteralPath (Join-Path $voxHome $name)) { throw "GPU destination exists; preserve and inspect it" }
}
bun .\src\cli.ts setup gpu
if ($LASTEXITCODE -ne 0) { throw "Provisioning failed; do not qualify or activate" }

# The harness scopes child TEMP/TMP and cached tempfile defaults to each --out.
# Do not change the parent PowerShell TEMP/TMP settings.
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
& "$voxHome\pn-onnx-gpu-venv\Scripts\python.exe" -I -B .\tools\qualify_gpu.py --home $voxHome --out "$scratch\open-vox-cuda13-lid-$stamp"
if ($LASTEXITCODE -ne 0) { throw "Planned GPU qualification failed; remain on CPU" }
& "$voxHome\kokoro-gpu-venv\Scripts\python.exe" -I -B .\tools\qualify_gpu.py --home $voxHome --out "$scratch\open-vox-cuda13-kokoro-$stamp"
if ($LASTEXITCODE -ne 0) { throw "Direct GPU qualification failed; remain on CPU" }
bun .\src\cli.ts doctor

# Activation is explicit and requires the qualified Kokoro GPU environment (either backend).
bun .\src\cli.ts runtime-profile cuda13
if ($LASTEXITCODE -ne 0) { throw "Activation rejected; settings preserved" }
```

**Kokoro only** (for example without the ONNX LID source assets): the same
prerequisite checks, then provision and qualify just `kokoro-gpu-venv`:

```powershell
if (Test-Path -LiteralPath (Join-Path $voxHome "kokoro-gpu-venv")) { throw "GPU destination exists; preserve and inspect it" }
bun .\src\cli.ts setup gpu --kokoro-only
if ($LASTEXITCODE -ne 0) { throw "Provisioning failed; do not qualify or activate" }
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
& "$voxHome\kokoro-gpu-venv\Scripts\python.exe" -I -B .\tools\qualify_gpu.py --home $voxHome --out "$scratch\open-vox-cuda13-kokoro-$stamp"
if ($LASTEXITCODE -ne 0) { throw "Kokoro GPU qualification failed; remain on CPU" }
bun .\src\cli.ts doctor   # CUDA13 profile: Kokoro qualified-cuda13 ...; LID ... LID stays on CPU
bun .\src\cli.ts runtime-profile cuda13
```

`--kokoro-only` skips `pn-onnx-gpu-venv` and the ONNX LID asset check, installs
only the 23 common wheels (~1.31 GB) with the same hashes and isolation, and keeps
the same 12 GiB free-space floor and existing-destination refusal (an existing
`pn-onnx-gpu-venv` is left untouched). A later full `setup gpu` refuses because
`kokoro-gpu-venv` already exists.

What `setup gpu` downloads and how it isolates them, what qualification checks, and
how doctor verifies the GPU environments: see
[CUDA13 provisioning and qualification internals](docs/gpu-provisioning.md).

Activation changes only the raw `runtimeProfile` JSON field, preserving other
settings, including unknown keys. The sidebar **Runtime** chip (see
[Sidebar block](#sidebar-block)) switches through the same gate and writer. Roll back
explicitly with `bun .\src\cli.ts runtime-profile cpu` or the chip; keep all
environments/assets for inspection.
Mock tests do not certify real GPU compatibility, performance or audio quality.

Doctor hashes local files and probes pinned imports/versions without loading model
weights. An `OK` contextual line means those checks passed, not listening or LID
accuracy acceptance. `WARN` means explicit degraded dictionary/base fallback.
Known names/expressions and acronym policies still work without LID, but they do
**not** satisfy automatic contextual pronunciation of previously unknown terms.
Piper/SAPI retain bounded text-only speech with reduced pronunciation capability.

No-playback acceptance runs and the CPU vs GPU benchmark are maintainer tools: see
[Benchmarks and acceptance](docs/benchmarks-and-acceptance.md).

## Sidebar block

`open-vox install` adds an **Open-Vox** block to the OpenCode sidebar. The whole block
collapses under its `▾ Open-Vox` title (click the title; the `●` service icon on the
right is a separate target). Inside: the ES/EN voices, a full-width **Runtime** bar, a
2×2 grid of buttons (**Pause**, **Voice**, **Speak/Repeat**, playback rate) and a
collapsible **Stats** section. Whether the block and Stats are open is remembered across
restarts and sessions in `%LOCALAPPDATA%\open-vox\ui-state.json` (defaults: block open,
Stats closed); it is presentation only and never touches `config.json`.

- **Service On/Off**: the title icon shows confirmed On (green), Off (red), or
  unconfirmed (neutral and not clickable). Off cancels this instance's work,
  clears Pause without resuming and deletes retained WAV audio after holds release.
  On permits new narration only; it restores neither discarded audio nor position.
  Pause/Speak/Repeat are unavailable while Off; Voice remains available. The state is
  remembered with Pause and the playback rate (see below), not in shared config. A
  statically unavailable instance cannot be enabled.
  Playback-rate preference is separate from this service control and synthesis speed.

- **Pause / Resume**: freezes the narration that is playing (same audio, same
  position). While paused, only the latest valid completed response is retained,
  without synthesis or playback. **Resume** narrates it once, discarding obsolete
  frozen audio before starting. If no new response exists, Resume continues valid
  frozen audio from the same position, without synthesizing again.
  Pause also clears the queue and mutes new narrations for **this OpenCode instance
  only**. A narration that is still being synthesized has no audio to hold yet, so
  it is cancelled. If the player cannot pause (the one-shot fallback player, or a
  player that does not answer), Pause stops that narration instead and Resume has
  nothing to continue. A new OpenCode instance starts in the Pause state of the last
  session that changed it (see **Remembered controls**). The button shows the state
  the plugin confirmed, so it is disabled until the plugin has answered.
- **Voice**: opens a list of voices; picking one changes the voice for that
  language immediately.
- **Speak / Repeat**: **Speak** generates and plays the latest eligible
  response when it has no audio of its own. Failed or cancelled generation can be
  retried manually; repeated clicks cannot restart pending preparation or synthesis.
  Once that response has audio, **Repeat** restarts its exact WAV without synthesis.
  Older response audio never enables Repeat for newer text. Voice, synthesis speed
  and engine changes apply to Speak/new narration, not Repeat. Both actions are
  unavailable while paused or Off, without a valid latest target for the displayed
  session, or while instance discovery is missing/ambiguous. After a restart or
  re-enabling, the displayed session can recover its latest persisted response for
  an explicit Speak click. Discovery never generates or plays audio. A newer user
  request or unfinished response prevents falling back to an older answer.
  Recovery examines at most 100 recent messages, caches discovery for five seconds
  and revalidates clicks; ambiguous, missing or invalid history leaves Speak disabled.
- **Playback rate**: the bottom-right button cycles **1.0x → 1.5x → 2.0x → 1.0x**
  from the confirmed instance preference. Unconfirmed state shows **Speed**;
  clicks never advance the label optimistically. It is disabled while Off or
  unconfirmed, but remains available while paused. The rate affects current and
  later playback, including Repeat, without rebuilding PN plans or WAV audio.
  A new instance starts at the rate of the last session that changed it (1x the
  first time); it survives Off/On and is never written to `config.json`.
  The label confirms stored preference, not audible application: missing host
  acknowledgment or SoundPlayer fallback can leave playback at its original rate.
- **Remembered controls**: Pause, service On/Off and the playback rate are saved to
  `%LOCALAPPDATA%\open-vox\runtime-state.json` each time one changes, and a new
  OpenCode instance starts from them, so a restart keeps what you last chose. The
  last session to change a control wins; each change only overwrites its own field.
  Already-open instances keep their own state and are not updated live. Restoring
  never replays audio, and the voice still warms up in the background while paused.
  Delete the file to return to the defaults (running, not paused, 1x).
- **Runtime: CPU / GPU** (full-width bar above the buttons): shows the
  confirmed shared `runtimeProfile` (**CPU** = `cpu`, **GPU** = `cuda13`; **CPU/GPU**
  while unconfirmed) and clicking it requests the other profile through the same
  control channel as the other buttons. The plugin applies exactly the
  `open-vox runtime-profile` gate: switching to CPU is always allowed; GPU requires
  only a qualified Kokoro GPU environment (see
  [Optional managed CUDA13 profile](#optional-managed-cuda13-profile-windows-cpython-313-amd64)).
  When GPU is not available the chip is muted and a click sends nothing and shows a
  warning toast with the reason (`Kokoro GPU not qualified (<code>): see open-vox doctor`).
  Switching to GPU first asks for confirmation, because the model is loaded into VRAM on
  the next narration. Switching to CPU also asks first, then unloads the persistent model
  immediately (frees VRAM) instead of waiting for the next narration or the idle timeout;
  a synthesis in flight at that moment is cancelled. The CLI `runtime-profile` command does not unload a
  running plugin's model.
  An accepted change writes only `runtimeProfile` (like the CLI), is shared by every
  OpenCode instance and the CLI, and applies from the next narration. The label
  changes only after the plugin confirms the new value; it is available while paused or Off.
- **Stats** (collapsible, closed by default; click to expand): timings of the latest
  synthesized narration of the session, shown while it plays and dropped when the
  devices are (settings change, Stop, Off). **To audio** runs from the response reaching
  the sink to the moment playback is requested (the player's own startup is not
  included); **Preparation** is plan preparation plus queue wait; **Synthesis** is the
  engine time (a cold model load is included in the first one); **Audio** is the WAV
  duration read from its header; **Text** is the narrated characters and chars/s; **Speed**
  is audio seconds per synthesis second. Repeating cached audio keeps the same figures
  (nothing is synthesized). Nothing is persisted. The first row of Stats is the model device row
  (see [Model runtime status](#model-runtime-status)), and the `?` at the right end of the
  Stats title opens a dialog that explains every figure next to its current value.

Each server plugin instance retains at most one latest manual response and one last
audio artifact, bound to its session and message. Switching sessions invalidates
in-flight manual discovery; another session cannot act on the old target. Returning to the owner session
permits Repeat only while the latest valid response still owns that audio.
Failed/cancelled/invalid generation keeps prior audio without assigning it to newer
text. Pause keeps
the paused playback (and its audio file) until Resume or until it is discarded: a new
user turn, a session error, message removal, an assistant error, deleting the owner
session or disposing the plugin invalidates affected work, including retained text,
and the instance stays paused until Resume. Off clears all pending text as well.
Resume with neither retained text nor valid frozen audio only unmutes future
narration. Cached audio does not survive a plugin
restart. Deleting the owner session or disposing the plugin removes owned audio
after player handles close. Repeat requests received while paused remain rejected;
they are not retained completed responses.

For the voice, the block and the CLI share the same settings file, so a change in
one shows up in the other within a second. The block is a separate TUI plugin
(`tui/open-vox.tsx`) that `install` copies into `~/.config/opencode/tui-plugins`
and registers in `tui.json`; existing entries are preserved.

How the buttons reach the plugin (control channel) and where cached audio is stored:
see [Architecture › Sidebar control channel and audio storage](docs/architecture.md#sidebar-control-channel-and-audio-storage).

### Model runtime status

Inside **Stats**, the first row (`LID: CPU · Kokoro: GPU`) shows each model's last confirmed
selected runtime for the displayed session. CUDA is labeled **GPU**; absent,
unused or legacy diagnostics show **Pending**, never an assumed CPU. Direct
Kokoro synthesis does not use LID, so its LID field stays Pending.

The row confirms a successful narration job's registered provider/device, not GPU
utilization, all-node GPU execution, or successful LID inference. A detector can
select a runtime and still fall back after an inference failure. Workers run per
utterance: these labels do not mean models remain loaded. No models or probes run
just to populate the row.

A new synthesis attempt clears the previous snapshot; success replaces both
fields together, including missing values. Failed, cancelled or timed-out work
stays Pending. Stop, session invalidation/deletion, Off, disposal and observed
engine/backend/settings changes clear confirmation and reject stale completion.
Pause never confirms cancelled synthesis; a genuinely frozen cached playback
does not create a new outcome. Repeat preserves confirmation without rerunning
models. Unconfirmed, conflicting or expired sidebar connections show Pending.

## Environment variables

These override the settings file when set:

- `OPEN_VOX_DISABLED=1` mutes everything.
- `OPEN_VOX_ENGINE`, `OPEN_VOX_SPEED`, `OPEN_VOX_KOKORO_VOICE_ES`, `OPEN_VOX_KOKORO_VOICE_EN`.
- `OPEN_VOX_VOICE_ES` / `OPEN_VOX_VOICE_EN`: Piper model names.
- `OPEN_VOX_HOME`: where models and settings live (default `%LOCALAPPDATA%\open-vox`).
- `OPENCODE_CONFIG_DIR`: OpenCode config directory (default `~/.config/opencode`).
- `OPEN_VOX_LOG=<file>`: write a small diagnostic log.

## Renamed from agentVoz

The project used to be called agentVoz. `open-vox install` migrates a previous
installation: it moves `%LOCALAPPDATA%\agentVoz` (settings, models, voices) to
`%LOCALAPPDATA%\open-vox`, removes the old `agentvoz` plugin files from OpenCode,
and keeps your other plugins. The old `AGENTVOZ_*` environment variables still
work as a fallback for the new `OPEN_VOX_*` names.

## Known limits

- `opencode run` exits right after the session goes idle, which can cut speech
  short. Use the TUI or a server session.
- Contextual ES/EN pronunciation requires explicit `setup narration`. Missing or
  unusable evidence falls back to policies and the configured base language; no
  automatic new-term accuracy or listening qualification is claimed.
- The Voice list covers Kokoro voices only. With the Piper or SAPI engines, use
  `OPEN_VOX_VOICE_*` or the Windows settings instead.
- Automated sidebar checks use opentui's test renderer; live evidence is limited
  to the user-confirmed Repeat scenario below, not full sidebar qualification.
- Repeat has deterministic fake-process, isolated-filesystem, attached SDK
  transport, handshake and UI-guard tests plus a TSX transpile check. After the
  sidebar session-binding fix and a user-controlled restart, the user confirmed
  Repeat enabled and replayed a newly narrated answer in the live session.
  This does not qualify every Windows engine, session switching/deletion, player
   handle cleanup or host-disposal timing. Per-instance Pause (control channel and
   confirmed-state display) has deterministic fake-transport tests only; its live
   sidebar behavior is not yet verified. Real Pause/Resume of the player host is
   covered by fake-host tests plus an opt-in muted smoke test
   (`OV_PLAYER_SMOKE=1 OV_PLAYER_MUTE=1 bun test test/player.test.ts`); it has not
   been judged by ear or in a live OpenCode session.
- Event freshness is bounded by observation: a delayed historical user update
  could in theory look fresh. Real-host traces: see
  [Development › Task records](docs/development.md#task-records).

## Verify locally

```powershell
bun test
node ./node_modules/typescript/bin/tsc --noEmit
```

Tests use fake clients and fake process spawners, with in-memory filesystem
fixtures and isolated temporary filesystem tests. They never play audio or touch
your OpenCode configuration.

An optional smoke test drives the real player host with muted volume
(`OV_PLAYER_MUTE=1`, no audible audio):

```powershell
$env:OV_PLAYER_SMOKE = "1"; bun test test/player.test.ts
```

## Further documentation

- [Architecture](docs/architecture.md): how it works, persistent narration model
  ownership, pre-load runtime device selection, sidebar control channel and audio storage.
- [CUDA13 provisioning and qualification internals](docs/gpu-provisioning.md):
  `setup gpu` downloads and isolation, qualification checks, doctor GPU verification.
- [Benchmarks and acceptance](docs/benchmarks-and-acceptance.md): no-playback
  persistent transport acceptance, persistent-worker acceptance results, CPU vs GPU benchmark.
- [Development](docs/development.md): branch workflow, local verification, ODD task records.
