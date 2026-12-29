# V1 feature port

Bring the features added on the OpenCode V2 line (`feat/opencode-v2`, tip `0a8a5ef`) back into the OpenCode V1 plugin on `main`, keeping the V1 plugin API (`@opencode-ai/plugin`). V2 stays separate on branch `opencode-v2`. Work branch: `feat/v1-feature-port`. Port source: `0a8a5ef` (not `c8a0bd0`: the CUDA13 refusal rule changed between them).

## Specs

- S1 (F1) Per-role GPU inspection: `inspectGpuRole(home, role)` in `src/gpu-runtime.ts`; `inspectGpuProfile` reports each role; `selectGpuPython` checks only the requested role. Shared `runtimeProfileRefusal(profile, kokoroGpu)` in `src/config.ts`: CUDA13 requires only a qualified Kokoro GPU env (no ONNX backend requirement).
- S2 (F2) Split narration runtime: LID plan resolved on CPU (`resolvePlanInCpu`, one-shot `--resolve-plan` subprocess) and passed to the persistent Kokoro GPU worker in `mode:"resolved"`; `kokoroPython` in `src/narration-runtime.ts`; cuda13 + torch backend uses a qualified Kokoro GPU env; `gpu-profile-requires-onnx` diagnostic removed; `selectDirectKokoroPython` drops the ONNX requirement.
- S3 (F3) `scripts/narration_worker.py`: resolved mode, `--lid-backend none`, `--resolve-plan` CLI.
- S4 (F4) `open-vox setup gpu --kokoro-only` with role-aware asset checks (`src/setup-gpu.ts`, `src/cli.ts`).
- S5 (F5) CLI: `runtime-profile` uses the shared refusal with message `CUDA13 refused: … Settings were preserved.`; `doctor` reports Kokoro and LID GPU status separately; help text updated. No V2 installer/registration changes.
- S6 (F6) Runtime-profile control actions `profile:cpu` / `profile:cuda13` and fields `runtimeProfile` / `gpuAvailable` / `gpuReason` in `src/repeat-control.ts`; `createRuntimeProfileControl` (5 s GPU-status cache) wired into the V1 `OpenVoxPlugin` through the existing `tui.command.execute` bus and `controlOptions`. Not ported: `createPluginHooks`, `host-types`, `src/rpc.ts`.
- S7 (F7) V1 sidebar `Runtime: CPU/GPU` chip below the device label, toggling the profile, refusals shown with `api.ui.toast({variant:"warning", message})`; `repeat-ui.ts` profile toggle logic; chip polish (padding 1, disabled background, column `gap={0}`). Keep `publishAttached`. No V2 TUI APIs.
- S8 V1 and V2 live as two long-lived branches in the same repo: `main` = V1, `opencode-v2` = V2 (user decision, L2).
- S9 Out of scope for now: repository polish, branch tidy-up and documentation reorganization happen after the implementation (L1).

## Tasks

- [x] T0 — Baseline: V1 `bun test` + `bun run typecheck` on `main`; run the `0a8a5ef` test suite in a temp worktree to learn the WIP state of F1–F5 — inline — commit: n/a (evidence L4)
- [x] T1 — S1 — worker — commit: 39585d9
- [x] T2 — S2, S3 — worker — commit: 1378ac4
- [x] T3 — S4 — worker — commit: b226fbb
- [x] T4 — S5 — worker — commit: 2ce77fc
- [ ] T5 — S6 — worker — commit:
- [ ] T6 — S7 — worker — commit:
- [ ] T7 — S1–S7 — reinstall into OpenCode V1 (`open-vox install`, `open-vox doctor`) and live check — inline — commit: n/a

Verification per task: `bun test`, `bun run typecheck`; Python tests with the Kokoro venv: `"$LOCALAPPDATA/open-vox/kokoro-venv/Scripts/python.exe" -m unittest discover -s test/python` (system Python lacks numpy/soundfile). Port tests from `0a8a5ef` alongside each feature (see L3 mapping); V2-only tests (`opencode-v2`, `tui-v2`, `v2-only`, `installer` V2 registration) are not ported.

## Log

- L1 (user, verbatim): "vamos a arrancar con openvox, esto sera complejo pero a incorporar las funciones mencionadas, pero una vez lista la implementacion, vamos a pulir el repositorio. primero lo que quiero es tener las versiones v1 y v2 separadas, no sé si es conveniente en el mismo repo, pero si se puede y es factible, me gustaria que este en el mismo repo. De forma que una vez terminada la implementacion de las funcionalidades, ordenaremos las ramas y las documentaciones"
- L2 Decision: two long-lived branches (not dual adapters / monorepo). `origin/opencode-v2` = `c8a0bd0`; `origin/main` force-pushed to V1 `1c08cbf` by the user. Uncommitted V2 work preserved as local WIP commit `0a8a5ef` on `feat/opencode-v2` (not pushed).
- L3 Explorer map (task my90g4aq-1-dag9): order F1 → F2+F3 → F4 → F5 → F6 → F7. Tests: F1 `test/gpu-runtime.test.ts`, `test/config.test.ts`; F2 `test/gpu-runtime.test.ts` (cuda13+torch, direct Kokoro), `test/kokoro-engine.test.ts`; F3 `test/python/test_narration_worker.py`; F4 `test/setup-gpu.test.ts`; F5 `test/cli.test.ts` (kokoro-only, refuses-cuda13, torch, doctor cases only); F6 `test/repeat-control.test.ts`, `test/wiring.test.ts` profile tests (need V1 adaptation); F7 `test/repeat-ui.test.ts`. V1 wiring points: `open-vox-v1` `src/plugin.ts:318-329` (`createOpenVox` controlOptions), `:523` `OpenVoxPlugin`, `:577` `client.tui.publish`; `tui/open-vox.tsx:10,32` (`publishAttached`), `:63` (`api.ui.toast`). Open: `0a8a5ef` is WIP — F2/F3 may be incomplete; Python test command unverified.
- L4 T0 baseline: V1 `1c08cbf`: `bun test` 793 pass / 5 skip / 0 fail, typecheck OK. WIP `0a8a5ef`: `bun test` 934 pass / 0 fail, typecheck OK (WIP is green). Python on V1 with kokoro-venv: 1 pre-existing failure `test_mock_qualification_publishes_only_after_all_evidence_and_preserves_failures`, 5 skipped; not caused by the port — must not get worse.
- L5 T1 done (39585d9): `src/gpu-runtime.ts` and `src/config.ts` taken whole from `0a8a5ef` (diff was F1-only); tests `test/config.test.ts`, F1 parts of `test/gpu-runtime.test.ts` (F2 cases held back for T2). RED: missing exports `runtimeProfileRefusal`/`inspectGpuRole`; GREEN: `bun test` 797 pass / 5 skip / 0 fail, typecheck OK (parent-verified). Side effect intended by S1: `src/kokoro-engine.ts:269` `selectGpuPython(root, "kokoro", …)` now uses GPU when only Kokoro is qualified. Env note: kokoro-engine/acceptance tests need `tmpdir()/opencode` to exist (pre-existing test fragility; 16 ENOENT in sandbox temps).
- L6 T2 done (1378ac4): 0a8a5ef F2/F3 was complete (no gaps). Files taken whole from 0a8a5ef (F2/F3-only diffs): `src/narration-runtime.ts`, `src/kokoro-engine.ts`, `scripts/narration_worker.py`, plus F2/F3 tests. Parent-verified: `bun test` 807 tests / 0 fail, typecheck OK, Python 287 run with only the known `test_mock_qualification…` failure (worker: passes when TMP points to the system temp → likely temp-dir fragility, not a defect). README CUDA13 section (README.md:243-247, ONNX requirement) deferred to T4 so docs match the CLI change. Runtime: cuda13+torch now runs Kokoro on GPU; planned utterances spawn one CPU `--resolve-plan` subprocess each — real-GPU behaviour verified only in T7.
- L7 T3 done (b226fbb): `src/setup-gpu.ts` whole from 0a8a5ef; from `src/cli.ts` only the `--kokoro-only` option/help/usage/dispatch (V1 `install --no-tui` kept). Usage message is now `Usage: open-vox setup kokoro|piper|narration|gpu [--kokoro-only]`. Parent-verified: `bun test` 811 tests / 0 fail, typecheck OK, `setup gpu --bogus` → usage + exit 2.
- L8 T4 done (2ce77fc): S5 parts of `src/cli.ts` only; refusal `CUDA13 refused: Kokoro GPU not qualified (<code>): see open-vox doctor. Settings were preserved.` exit 1; doctor per-role GPU line. README CUDA13 section rewritten to the split runtime. Parent-verified: `bun test` 813 tests / 0 fail, typecheck OK. Live `open-vox doctor` on the user's machine: `OK CUDA13 profile: Kokoro qualified-cuda13 …; LID gpu-dependencies-unavailable … LID stays on CPU` (V1 previously reported the whole profile unavailable). Polish backlog: `src/cli.ts` comment "Same shared gate as the sidebar toggle" is true only after T6; README:202 "Workers still start per utterance, not persistently" conflicts with the persistent-worker wording.
