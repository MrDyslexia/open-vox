# Development

Maintainer notes for the open-vox V1 line (`main`, OpenCode V1).

## Branch workflow

`main` targets OpenCode V1; `opencode-v2` targets OpenCode V2. The rules for cutting
work branches, cherry-picking shared-core fixes and the `line-guard` check are in the
README under [OpenCode versions and branches](../README.md#opencode-versions-and-branches).

## Local verification

`bun test`, the TypeScript check and the opt-in muted player smoke test are in the
README under [Verify locally](../README.md#verify-locally). Benchmarks and
no-playback acceptance runs are in [Benchmarks and acceptance](benchmarks-and-acceptance.md).

## Task records

Design decisions, acceptance details and real-host evidence live in ODD task
documents under [`odd/tasks/`](../odd/tasks/):

- Wire/source-range and lifecycle acceptance details (contextual pronunciation) are
  tracked in [`odd/tasks/pronunciation-normalization.md`](../odd/tasks/pronunciation-normalization.md).
- Historical failed reader/native-pipe evidence for the persistent worker is preserved in
  [`odd/tasks/persistent-narration-worker.md`](../odd/tasks/persistent-narration-worker.md).
- Event freshness: real-host traces are in [`odd/tasks/bootstrap.md`](../odd/tasks/bootstrap.md).
