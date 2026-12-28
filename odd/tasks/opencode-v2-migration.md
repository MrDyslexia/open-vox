# OpenCode v2 migration (target 2.6.7)

Make open-vox a V2-only plugin on `main` for OpenCode 2.6.7, continuing the unvalidated port in `8f59ef3`/`6486777` (see `odd/tasks/opencode-v2-port.md`). V1 stays frozen on branch `open-vox-v1` at `1c08cbf`. Plan source: Obsidian `01-Projects/Open-Vox/Open-Vox - Migracion a OpenCode v2.md`; pattern: sibling project `status-provider`.

## Specs

- S1 — Target runtime is OpenCode `2.6.7` (installed `opencode v2.6.7`), with `@opencode/plugin` 2.6.7 types; `@opencode-ai/*` V1 SDK removed once unused.
- S2 — `main` is V2-only (status-provider pattern): V1 frozen on `open-vox-v1` (`1c08cbf`); `OpenVoxPlugin` V1 export and V1-only paths removed.
- S3 — Preserved requirements (Obsidian plan): narrate only final user-directed assistant responses — never partial tokens, tools, reasoning, errors, compaction, or child-session responses; synthesis stays local; `sherpa-onnx` stays excluded; original text never modified; audio failures never block the written response.
- S4 — Server entrypoint uses `Plugin.define` and `Rpc.define` typed against 2.6.7, with one cleanup path releasing listeners, queues, RPC and processes.
- S5 — Event adapter filters by event `types` and by `location` (directory and `workspaceID`); handles all `SessionMessageInfo` kinds conservatively (unknown ⇒ do not narrate); no duplicate narration on reconnect or repeated events.
- S6 — TUI is type-checked (no `@ts-nocheck`), uses `ctx.data.location.default()` fallback and filters RPC events by location.
- S7 — Install via `opencode.json` `"plugins": [repoPath]` with `exports` `./server`/`./tui` and `oc-plugin`, replacing the copy-and-rewrite installer; install/uninstall clean the old `plugins/open-vox.js`, `tui-plugins/open-vox*` and `cli.json` entries.
- S8 — Live validation in isolated config (`OPENCODE_CONFIG_DIR` + `opencode --standalone --print-logs`): plugin loads, a real turn is narrated once, compaction/revert/interrupt are not narrated, sidebar renders and controls round-trip. Evidence distinguishes simulated tests, synthesis to file, playback and heard audio.

## Tasks

- T1 — S1: restore baseline (`bun install`, `bun test`, `bun run typecheck`) — inline — commit: n/a — DONE (L5)
- T2 — S1, S2: dependencies to `@opencode/plugin` 2.6.7 (+ `@opentui/solid`, `solid-js`); drop V1 export/publish — inline — commit: 98a3362 — DONE (L6)
- T3 — S4: typed server (`Plugin.define`, `Rpc.define`, real `Context`/`SessionMessageInfo`) — inline — commit: pending
- T4 — S3, S5: harden event adapter with 2.6.7-shaped fixtures; decide `session.idle` vs `session.execution.succeeded` — inline — commit: pending
- T5 — S6: type-checked TUI with location fallback/filter and `ResolvedTheme` check — inline — commit: pending
- T6 — S7: packaging and install via `opencode.json` plugins — inline — commit: pending
- T7 — S8: live isolated validation — inline (user observes audio) — commit: n/a
- T8 — S2, S7: update README and ODD docs to V2-only — inline — commit: pending

## Log

- L1 — User request: "vamos a trabajar en la migracion del plugin open-vox a opencode v2, puedes usar mi github y obsidian para encontrar el contexto del proyecto"
- L2 — Decisions (user, 2026-12-29): clone at `C:/Users/pc/Documents/Proyectos/open-vox`; continue from `main` (6486777) with the V2 attempts; target OpenCode 2.6.7; status-provider branch pattern (V1 frozen on `open-vox-v1`, main V2-only). Work branch `feat/opencode-v2`. `open-vox-v1` is local only (not pushed).
- L3 — Context: original checkout `C:/Users/pc/Documents/open-vox`, stash `e8c8a76` and local branch `opencode-v1` no longer exist; `1c08cbf` is in `main`. Previous port was validated only on 2.0.32 (814 pass), never with spoken narration or live sidebar.
- L4 — Explorer findings: `ctx.session.context` is the model context window (not full history); `SessionMessageInfo` includes synthetic/system/skill/shell/compaction/idle kinds dropped by `v1Messages`; no event `types` filter or `workspaceID` scoping; TUI is `@ts-nocheck` and excluded from tsconfig; `server.connected` is never yielded by the plugin event domain.
- L5 — Baseline at 6486777: `bun test` 801 pass / 5 skip / 13 fail; all 13 failures in `test/setup-onnx.test.ts` because the default test interpreter (`kokoro-venv` python) is not provisioned. With `OPEN_VOX_TEST_PYTHON=C:/Users/pc/AppData/Local/Programs/Python/Python313/python.exe`: 814 pass / 5 skip / 0 fail. `tsc --noEmit` exit 0 (TUI excluded from tsconfig).
- L6 — T2 done (S1, S2). `package.json`: removed `@opencode-ai/plugin`/`@opencode-ai/sdk` 1.18.35; added exact devDependencies `@opencode/plugin` 2.6.7, `@opentui/core`/`@opentui/solid` 0.9.18, `solid-js` 1.9.17 (types only: the TUI resolves them from OpenCode at runtime) and peerDependency `@opencode/plugin` 2.6.7; `bun install` updated `bun.lock`. Removed V1 `OpenVoxPlugin` (`client.tui.publish`) from `src/plugin.ts` and its re-export (`src/index.ts` deleted by the parent before commit; it was unreferenced), and the dead V1 attached `publishAttached`/`tui.publish` helper from `src/repeat-ui.ts`. New `src/host-types.ts` holds the V1-shaped Session/Message/Part/Event/Hooks subset the coordinator consumes (type-only refactor; T3/T4 retype against 2.6.7). Tests: `wiring.test.ts` "plugin entry point" now boots `createPluginHooks` with a recording publish (all 3 tests kept); removed the one test "attached v2 SDK publish emits the exact event body and directory through fake transport" (it exercised the removed V1 SDK `/tui/publish` path); TUI guard now rejects any `@opencode-<suffix>/plugin` scope. Verification: `tsc --noEmit` exit 0; `grep -rn "@opencode-ai" src test package.json` empty; `bun test` (with `OPEN_VOX_TEST_PYTHON`) 813 pass / 5 skip / 0 fail of 818 (= baseline 814 − removed test) when `TEMP`/`TMP` point to the user temp; in a sandbox temp lacking an `opencode` subdirectory, 16 tests (`bench-persistent`, one `kokoro-engine`) fail with `ENOENT mkdtemp <tmp>\opencode\...` — environmental, since `test/bench-persistent.test.ts:10` assumes `tmpdir()/opencode` exists.
- L7 — Native review for T2 (lineage review-0d6e1248f6288997) blocked: no model configured for review-risk/review-reliability. User decision (2026-12-29): disable RDD for this clone (`gentle-ai review mode disable --scope clone`); the independent verifier remains the outside check.
- L8 — Independent verify of 98a3362: S1 pass, S2 pass (813 pass / 5 skip / 0 fail, tsc 0, frozen lockfile consistent, no `@opencode-ai`). Follow-ups: README.md:459 still mentions `tui.publish` (T8); `test/bench-persistent.test.ts:10` assumes `tmpdir()/opencode` exists (pre-existing).
