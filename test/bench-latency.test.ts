import { expect, test } from "bun:test";
import { samples, validateDevices, milestoneIntervals } from "../tools/bench_latency";

test("synthetic Spanish samples cover distinct lengths through 1200 characters", () => {
  const texts = samples();
  expect(texts.map(text => text.length)).toEqual([100, 300, 600, 900, 1200]);
  expect(texts.every(text => text.endsWith("."))).toBe(true);
});

test("device evidence allows split GPU but rejects CPU fallback for Kokoro", () => {
  expect(validateDevices("cpu", { lid: "cpu", kokoro: "cpu" })).toBe(true);
  expect(validateDevices("cuda13", { lid: "cpu", kokoro: "gpu" })).toBe(true);
  expect(validateDevices("cuda13", { lid: "gpu", kokoro: "gpu" })).toBe(true);
  expect(validateDevices("cuda13", { lid: "cpu", kokoro: "cpu" })).toBe(false);
  expect(validateDevices("cpu", undefined)).toBe(false);
});

test("sampled milestones report only observed adjacent intervals", () => {
  expect(milestoneIntervals([{ stage: "imports", ms: 5 }, { stage: "kokoro-load", ms: 25 },
    { stage: "ready", ms: 45 }, { stage: "synthesis", ms: 100 }, { stage: "result", ms: 180 }]))
    .toEqual({ "imports->kokoro-load": 20, "kokoro-load->ready": 20, "ready->synthesis": 55, "synthesis->result": 80 });
  expect(milestoneIntervals([])).toEqual({});
});
