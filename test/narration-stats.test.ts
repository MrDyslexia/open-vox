import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpeechSink, wavDurationMs, type SpeechProcess } from "../src/speech-sink";
import { createRepeatControl, decodeCommand, encodeCommand, narrationStats, REPEAT_PREFIX } from "../src/repeat-control";
import { createRepeatUi, sameView, statsDetails, statsLines } from "../src/repeat-ui";
import type { AudioStore } from "../src/audio-cache";

const done = (code = 0): SpeechProcess => ({ exited: Promise.resolve(code), kill() {} });

function wav(path: string, seconds: number, rate = 24000) {
  const data = Buffer.alloc(rate * 2 * seconds);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([head, data]));
}

describe("narration stats", () => {
  test("wavDurationMs reads the header and is undefined for anything that is not a WAV", () => {
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
    const root = mkdtempSync(join(tmpdir(), "opencode", "wav-stats-"));
    try {
      wav(join(root, "a.wav"), 2);
      expect(wavDurationMs(join(root, "a.wav"))).toBe(2000);
      writeFileSync(join(root, "bad.wav"), "not a wav at all");
      expect(wavDurationMs(join(root, "bad.wav"))).toBeUndefined();
      expect(wavDurationMs(join(root, "missing.wav"))).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the sink measures preparation, synthesis and time to audio, and drops them with the devices", async () => {
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
    const root = mkdtempSync(join(tmpdir(), "opencode", "sink-stats-"));
    try {
      let clock = 1000;
      const file = join(root, "audio.wav"); wav(file, 3);
      let current: { sessionID: string; messageID?: string; revision: number; file: string } | undefined;
      const cache = { candidate: () => file, hold: () => () => {}, discard() {},
        promote: (_c: string, sessionID: string, messageID?: string) => { current = { sessionID, messageID, revision: 1, file }; return true; },
        current: () => current } as unknown as AudioStore;
      const engine = Object.assign(() => done(), { synthesizePlan: () => { clock += 700; return done(); } });
      let identity = "a";
      const sink = createSpeechSink({ engine, cache, now: () => clock, deviceIdentity: () => identity,
        preparePlan: (text, language, policy) => { clock += 40; return require("../src/markdown-narration").createNarrationPlan(text, language, policy); },
        player: () => { clock += 5; return done(); } });
      expect(sink.stats!("s")).toBeUndefined();
      await sink({ sessionID: "s", messageID: "m", text: "Hello world" });
      const stats = sink.stats!("s")!;
      expect(stats).toMatchObject({ prepMs: 40, synthMs: 700, totalMs: 740, chars: 11, audioMs: 3000 });
      expect(sink.stats!("other")).toBeUndefined();
      identity = "b"; expect(sink.stats!("s")).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the wire format validates and copies stats; hostile values never decode", () => {
    const good = { prepMs: 12.4, synthMs: 700, totalMs: 740, chars: 11, audioMs: 3000 };
    expect(narrationStats(good)).toEqual({ prepMs: 12, synthMs: 700, totalMs: 740, chars: 11, audioMs: 3000 });
    for (const bad of [{ ...good, synthMs: -1 }, { ...good, chars: Infinity }, { ...good, totalMs: "1" }, { ...good, prepMs: 9e9 }, null, 5])
      expect(narrationStats(bad)).toBeUndefined();
    const base = { kind: "status", sessionID: "s", instance: "i", challenge: "c", revision: 0, paused: false, expires: Date.now() + 1000 };
    expect(decodeCommand(encodeCommand({ ...base, stats: good } as never))?.stats).toEqual(narrationStats(good));
    expect(decodeCommand(encodeCommand({ ...base, stats: { ...good, chars: -2 } } as never))).toBeUndefined();
    expect(decodeCommand(encodeCommand(base as never))?.stats).toBeUndefined(); // Older status: no stats.
  });

  test("status publishes stats only while enabled and tolerates a throwing reader", async () => {
    const sent: string[] = [];
    let enabled = true, throwing = false;
    const control = createRepeatControl({ instance: "i", now: () => 5000, status: () => undefined, isPaused: () => false,
      isEnabled: () => enabled, repeat: async () => {}, publish: async c => { sent.push(c); },
      stats: () => { if (throwing) throw new Error("boom"); return { prepMs: 1, synthMs: 2, totalMs: 3, chars: 4 }; } });
    const hello = () => REPEAT_PREFIX + JSON.stringify({ kind: "hello", sessionID: "s", challenge: "c", expires: 6000 });
    await control.handle(hello()); expect(decodeCommand(sent.at(-1))?.stats).toEqual({ prepMs: 1, synthMs: 2, totalMs: 3, chars: 4 });
    enabled = false; await control.handle(hello()); expect(decodeCommand(sent.at(-1))?.stats).toBeUndefined();
    enabled = true; throwing = true; await control.handle(hello());
    expect(sent).toHaveLength(3); expect(decodeCommand(sent.at(-1))?.stats).toBeUndefined();
  });

  test("the sidebar view carries stats, treats a change as a different view, and formats rows", () => {
    const stats = { prepMs: 40, synthMs: 700, totalMs: 1840, chars: 140, audioMs: 8750 };
    const neutral = { paused: false, enabled: true, canControl: true, canRepeat: false, playbackSpeed: 1 as const };
    expect(sameView(neutral, { ...neutral, stats })).toBe(false);
    expect(sameView({ ...neutral, stats }, { ...neutral, stats: { ...stats } })).toBe(true);
    const lines = statsLines(stats);
    expect(lines.summary).toBe("1.84 s to audio");
    expect(lines.rows).toEqual(["To audio: 1.84 s", "Preparation: 40 ms", "Synthesis: 700 ms", "Audio: 8.75 s",
      "Text: 140 chars · 200 chars/s", "Speed: 12.5x realtime"]);
    expect(statsLines(undefined)).toEqual({ summary: "no data yet", rows: ["No narration measured yet"] });
  });

  test("the details dialog explains every figure with the current values, and says so when there is no data", () => {
    const text = statsDetails({ prepMs: 40, synthMs: 700, totalMs: 1840, chars: 140, audioMs: 8750 }, { lidDevice: "cpu", kokoroDevice: "gpu" });
    for (const name of ["LID: CPU · Kokoro: GPU", "To audio: 1.84 s", "Preparation: 40 ms", "Synthesis: 700 ms", "Audio: 8.75 s",
      "Text: 140 chars · 200 chars/s", "Speed: 12.5x realtime"]) expect(text).toContain(name);
    expect(text).toContain("excludes the player's own startup");
    const empty = statsDetails(undefined);
    expect(empty).toContain("To audio: no data yet"); expect(empty).toContain("LID: Pending · Kokoro: Pending");
    expect(statsDetails({ prepMs: 1, synthMs: 2, totalMs: 3, chars: 4 })).toContain("Audio: no data yet");
  });

  test("the ? target shares the Stats title row, opens the dialog on mouse-up and is separate from the collapse", () => {
    const source = readFileSync(new URL("../tui/open-vox.tsx", import.meta.url), "utf8");
    expect(source).toContain("onMouseUp={showStatsDetails}");
    expect(source).toContain("props.api.ui.DialogAlert");
    const title = source.indexOf("Stats</b>"), question = source.indexOf("<b>?</b>"), body = source.indexOf("statsOpen() ? (");
    expect(title).toBeGreaterThan(0); expect(question).toBeGreaterThan(title); expect(question).toBeLessThan(body); // Visible while collapsed.
    expect(source).not.toContain('"Details"');
  });

  test("the sidebar UI keeps stats from the accepted instance and hides them while Off", async () => {
    const sentCommands: string[] = [];
    const listeners: ((c: string) => void)[] = [];
    let time = 10_000;
    const ui = createRepeatUi({ subscribe: r => { listeners.push(r); return () => {}; }, now: () => time, id: () => "ch1",
      publish: async c => { sentCommands.push(c); }, onChange() {} });
    ui.refresh("s"); await new Promise(r => setTimeout(r, 0));
    const expires = time + 2000;
    const reply = (extra: object) => listeners[0]!(encodeCommand({ kind: "status", challenge: "ch1", instance: "i", sessionID: "s",
      revision: 0, paused: false, expires, ...extra } as never));
    const stats = { prepMs: 1, synthMs: 2, totalMs: 3, chars: 4 };
    reply({ stats }); time += 300; await new Promise(r => setTimeout(r, 0));
    expect(ui.view("s").stats).toEqual(stats);
    reply({ enabled: false, stats });
    expect(ui.view("s").stats).toBeUndefined();
  });
});
