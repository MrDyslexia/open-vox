# GPU runtime internals

How the Python workers choose CPU or CUDA, and what the optional CUDA13 setup,
qualification and doctor checks actually do. The user-facing steps (`setup gpu`,
`setup gpu --kokoro-only`, qualification commands, `runtime-profile`) are in the
README under
[Optional managed CUDA13 profile](../README.md#optional-managed-cuda13-profile-windows-cpython-313-amd64).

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

## CUDA13 provisioning, qualification and doctor

`setup gpu` creates only `pn-onnx-gpu-venv` and `kokoro-gpu-venv` under app home.
Downloads use anonymous HTTPS PyPI/file hosts, isolated pip, explicit hash-checked
URLs, no dependency resolver/cache, and child-only scratch under `Temp/opencode`.
It never co-installs CPU `onnxruntime` and `onnxruntime-gpu`: only Kokoro 0.6.1's
CPU ORT requirement is satisfied by the exact locked GPU distribution/import.
All other missing or incompatible dependencies fail readiness.
The Windows probe does not eagerly execute `dlinfo`'s glibc initializer, matching
phonemizer's Windows policy; its exact package/version/closure/origin checks remain.

Qualification uses synthetic Spanish/English input and existing local-only model
files. It checks valid nonempty LID evidence, finite nonempty Kokoro audio and CPU
sanity comparisons, then requires **per-model profiled CUDA compute node events**.
Provider advertisement/registration alone and memory-copy events are insufficient.
Legitimate CPU nodes are counted separately, not treated as all-node GPU failure.
WAV files, raw ORT profiles and a bounded report stay in the new scratch output;
there is no playback. The environment receives identity/asset-bound qualification
and filtered, hashed CUDA evidence only after successful checks. Failure returns
nonzero, preserves partial output and never activates settings.
Before any third-party dependency/model/phonemizer imports, the harness validates
and exclusively creates `--out` beneath local `Temp/opencode`, rejects traversal
and redirected paths, then scopes the child process's TEMP/TMP and Python's cached
`tempfile.tempdir` to that output. This includes phonemizer's default `mkdtemp()`
DLL-copy scratch. Prior environment values and the cache are restored on success
or failure; the calling shell's TEMP/TMP is never changed. A failed dependency
preflight may therefore leave a new empty output directory for inspection.

Doctor separates dependency readiness from inference qualification and requested
profile, for Kokoro and the LID separately. Each GPU environment is used only when
it is coherent and qualified; otherwise dispatch retains that component's existing
CPU path with a bounded diagnostic. Torch does not acquire a GPU installation. Managed native DLL files are checked against
distribution records before `preload_dlls(directory="")` and provider enumeration;
DLL directory handles remain alive without changing global PATH. Loaded NVIDIA
DLL provenance is checked, not described as hermetic Windows loader isolation.
Changed package/model file stamps invalidate the profile; the Python worker also
rechecks distribution/native hashes and interpreter identity before loading.
These local records are not signatures against a hostile local administrator.
