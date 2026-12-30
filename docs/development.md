# Development

Notes for contributors: trying the plugin in an isolated OpenCode config, where
task-level evidence lives, and historical notes. Branch rules (`main` = V1,
`opencode-v2` = V2, `line-guard`) are in the README under
[OpenCode versions and branches](../README.md#opencode-versions-and-branches).
Running the test suite is described in [Verify locally](../README.md#verify-locally).

## Testing in an isolated OpenCode config

To try the plugin without touching your real OpenCode setup, point both the
installer and OpenCode at an empty directory:

```powershell
$env:OPENCODE_CONFIG_DIR = Join-Path $env:TEMP "open-vox-oc-test"
New-Item -ItemType Directory -Force $env:OPENCODE_CONFIG_DIR | Out-Null
open-vox install
opencode --standalone --print-logs
```

Cautions:

- `OPENCODE_CONFIG_DIR` set in a shell is inherited by every OpenCode process
  started from it, including `opencode service restart` / service start. Never
  restart or start the background service from that shell: the service would
  then run with the isolated config and your normal OpenCode sessions would use
  it too. Use a fresh shell without the variable for service commands.
- Observed on OpenCode 2.6.7: with an isolated `OPENCODE_CONFIG_DIR`, model
  calls failed with `AI.Error` even with open-vox not installed (empty, copied
  and fully cloned config directories all failed). If prompts fail there, check
  the same setup without open-vox before suspecting the plugin.
- Set `OPEN_VOX_LOG=<file>` before starting OpenCode to log how the plugin
  handles each session event (see
  [Environment variables](../README.md#environment-variables)).

## Task documents (odd/)

| Topic | Where |
| --- | --- |
| Wire/source-range and lifecycle acceptance details for contextual pronunciation | [`odd/tasks/pronunciation-normalization.md`](../odd/tasks/pronunciation-normalization.md) |
| Historical failed reader/native-pipe evidence for the persistent worker | [`odd/tasks/persistent-narration-worker.md`](../odd/tasks/persistent-narration-worker.md) |
| Real-host event traces (event freshness is bounded by observation) | [`odd/tasks/bootstrap.md`](../odd/tasks/bootstrap.md) |
