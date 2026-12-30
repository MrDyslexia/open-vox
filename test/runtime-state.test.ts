import { expect, test } from "bun:test";
import { createPauseState } from "../src/plugin";
import { createSpeechSink } from "../src/speech-sink";
import { DEFAULT_RUNTIME_STATE, parseRuntimeState, readRuntimeState, writeRuntimeState } from "../src/runtime-state";
import type { ConfigFs } from "../src/config";

function memoryFs(initial?: string) {
  const files = new Map<string, string>(initial === undefined ? [] : [["state.json", initial]]);
  const fs: ConfigFs = {
    read: path => { const value = files.get(path); if (value === undefined) throw new Error("missing"); return value; },
    writeAtomic: (path, data) => { files.set(path, data); },
  };
  return { fs, files };
}

test("runtime state parser is tolerant and normalizes Off to not paused", () => {
  expect(parseRuntimeState(undefined)).toEqual(DEFAULT_RUNTIME_STATE);
  expect(parseRuntimeState({ paused: "yes", enabled: 1, playbackSpeed: 3, extra: true })).toEqual(DEFAULT_RUNTIME_STATE);
  expect(parseRuntimeState({ paused: true, enabled: true, playbackSpeed: 1.5 })).toEqual({ paused: true, enabled: true, playbackSpeed: 1.5 });
  expect(parseRuntimeState({ paused: true, enabled: false, playbackSpeed: 2 })).toEqual({ paused: false, enabled: false, playbackSpeed: 2 });
});

test("reads defaults when the file is missing or corrupt; writes merge one change into the last stored state", () => {
  expect(readRuntimeState("state.json", memoryFs().fs)).toEqual(DEFAULT_RUNTIME_STATE);
  expect(readRuntimeState("state.json", memoryFs("{not json").fs)).toEqual(DEFAULT_RUNTIME_STATE);
  const { fs, files } = memoryFs();
  writeRuntimeState({ playbackSpeed: 2 }, "state.json", fs);
  expect(writeRuntimeState({ paused: true }, "state.json", fs)).toEqual({ paused: true, enabled: true, playbackSpeed: 2 });
  expect(JSON.parse(files.get("state.json")!)).toEqual({ paused: true, enabled: true, playbackSpeed: 2 });
  expect(writeRuntimeState({ enabled: false }, "state.json", fs).paused).toBe(false);
});

test("a write failure never breaks the caller", () => {
  const fs: ConfigFs = { read: () => "{}", writeAtomic: () => { throw new Error("disk full"); } };
  expect(() => writeRuntimeState({ paused: true }, "state.json", fs)).not.toThrow();
});

test("instances follow the last writer: each change updates only its own field", () => {
  const { fs } = memoryFs();
  const a = createPauseState(() => {}, undefined, { initial: readRuntimeState("state.json", fs), onChange: patch => { writeRuntimeState(patch, "state.json", fs); } });
  const b = createPauseState(() => {}, undefined, { initial: readRuntimeState("state.json", fs), onChange: patch => { writeRuntimeState(patch, "state.json", fs); } });
  a.setPlaybackSpeed(2);
  b.setPaused(true); // stale instance B still changes only `paused`; A's newer speed survives
  const c = createPauseState(() => {}, undefined, { initial: readRuntimeState("state.json", fs) });
  expect([c.isPaused(), c.isEnabled(), c.getPlaybackSpeed()]).toEqual([true, true, 2]);
});

test("restoring state never fires pause/resume edges nor persists; later changes do", () => {
  const edges: string[] = [], writes: unknown[] = [];
  const state = createPauseState(() => edges.push("pause"), () => edges.push("resume"),
    { initial: { paused: true, enabled: true, playbackSpeed: 1.5 }, onChange: patch => { writes.push(patch); } });
  expect([state.isPaused(), state.isEnabled(), state.getPlaybackSpeed(), edges, writes]).toEqual([true, true, 1.5, [], []]);
  state.setPaused(false); state.setPaused(false); state.setPlaybackSpeed(1.5); state.setPlaybackSpeed(2);
  expect(edges).toEqual(["resume"]);
  expect(writes).toEqual([{ paused: false }, { playbackSpeed: 2 }]);
  state.setEnabled(false);
  expect(writes.at(-1)).toEqual({ enabled: false, paused: false });
  state.setEnabled(true);
  expect(writes.at(-1)).toEqual({ enabled: true });
});

test("restored Off is not paused, an incapable host ignores stored state, and a failing store never changes state", () => {
  expect(createPauseState(() => {}, undefined, { initial: { paused: true, enabled: false, playbackSpeed: 1 } }).isPaused()).toBe(false);
  const incapable = createPauseState(() => {}, undefined, { capable: false, initial: { paused: true, enabled: false, playbackSpeed: 2 } });
  expect([incapable.isPaused(), incapable.isEnabled(), incapable.getPlaybackSpeed()]).toEqual([false, false, 1]);
  const failing = createPauseState(() => {}, undefined, { onChange: () => { throw new Error("store failure"); } });
  failing.setPaused(true); failing.setPlaybackSpeed(2);
  expect([failing.isPaused(), failing.getPlaybackSpeed()]).toEqual([true, 2]);
});

test("startup warm-up still runs while paused, because it produces no audio", async () => {
  let warmups = 0;
  const cache = { candidate: () => "wav", current: () => undefined, promote: () => true, discard() {}, hold: () => () => {},
    forget() {}, clear() {}, dispose() {} };
  const engine = Object.assign(() => { throw Error("uncached path"); }, {
    warmup: () => { warmups++; return { exited: Promise.resolve(0), kill() {} }; },
  });
  const sink = createSpeechSink({ cache, engine, isPaused: () => true });
  await sink.warmup!();
  expect(warmups).toBe(1);
  await sink.dispose!();
});
