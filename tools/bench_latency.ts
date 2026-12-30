import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AudioCache } from "../src/audio-cache";
import { DEFAULT_CONFIG, type RuntimeProfile } from "../src/config";
import { defaultKokoroEngine } from "../src/kokoro-engine";
import { createSpeechSink } from "../src/speech-sink";
import { createNarrationPlan } from "../src/markdown-narration";
import { parseArguments, reserveOutput, waveMetrics } from "./bench_persistent";

export function samples(): string[] {
  const sentence = "La tecnología permite analizar el tiempo de respuesta y escuchar cada mensaje con claridad. ";
  return [100, 300, 600, 900, 1200].map(size => {
    const prefix = sentence.repeat(20).slice(0, size - 1).trimEnd();
    return prefix.padEnd(size - 1, " ") + ".";
  });
}

export function validateDevices(profile: RuntimeProfile, devices: { lid?: string; kokoro?: string } | undefined): boolean {
  return !!devices && (profile === "cpu" ? devices.lid === "cpu" && devices.kokoro === "cpu"
    : (devices.lid === "cpu" || devices.lid === "gpu") && devices.kokoro === "gpu");
}

export function milestoneIntervals(events: { stage: string; ms: number }[]): Record<string, number> {
  const intervals: Record<string, number> = {};
  for (let index = 1; index < events.length; index++) {
    const before = events[index - 1]!, after = events[index]!;
    intervals[`${before.stage}->${after.stage}`] = after.ms - before.ms;
  }
  return intervals;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const out = reserveOutput(args.out);
  const started = performance.now();
  const diagnostics: string[] = [];
  const engine = defaultKokoroEngine(process.env, () => ({ ...DEFAULT_CONFIG, engine: "kokoro",
    narrationBackend: "onnx", runtimeProfile: args.profile }), code => diagnostics.push(code));
  if (!engine) throw new Error("engine unavailable");
  const cache = new AudioCache(join(out, "audio"));
  let errors = 0;
  let planMs = 0;
  const sink = createSpeechSink({ engine, cache, narrationLanguage: "es", maxPending: 2,
    preparePlan: (text, language, policy) => { const start = performance.now();
      try { return createNarrationPlan(text, language, policy); } finally { planMs = performance.now() - start; } },
    player: () => ({ exited: Promise.resolve(0), kill() {} }), onError: () => { errors++; } });
  const rows: unknown[] = [];
  let failure: string | undefined;
  let requestedDeviceUsed = true;
  try {
    let generation: string | undefined;
    for (const [index, text] of samples().entries()) {
      for (let rep = 0; rep < args.requests; rep++) {
        const start = index === 0 && rep === 0 ? started : performance.now();
        const sessionID = `sample-${index}-${rep}`, messageID = sessionID;
        const oldErrors = errors;
        const events: { stage: string; ms: number }[] = [];
        const initial = engine.workerSnapshot?.()?.milestone;
        let previous = initial;
        const sample = () => { const stage = engine.workerSnapshot?.()?.milestone;
          if (stage && stage !== previous) { events.push({ stage, ms: performance.now() - start }); previous = stage; } };
        const timer = setInterval(sample, 2);
        try { await sink({ sessionID, messageID, text }); } finally { sample(); clearInterval(timer); }
        const elapsedMs = performance.now() - start;
        const audio = cache.current(), worker = engine.workerSnapshot?.(), devices = sink.devices?.(sessionID);
        if (errors !== oldErrors || audio?.messageID !== messageID) throw new Error("synthesis failed");
        if (!devices?.lid || !devices.kokoro) throw new Error("device evidence unavailable");
        if (!worker?.generation || !worker.pid || worker.state !== "idle") throw new Error("worker evidence unavailable");
        if (generation && generation !== worker.generation) throw new Error("worker generation changed");
        generation = worker.generation;
        requestedDeviceUsed &&= validateDevices(args.profile, devices);
        rows.push({ chars: text.length, repetition: rep + 1, cold: index === 0 && rep === 0,
          elapsedMs, planMs, sinkStats: sink.stats?.(sessionID), sampledMilestones: events,
          sampledIntervals: milestoneIntervals(events), devices, requestedDeviceUsed: validateDevices(args.profile, devices), audio: waveMetrics(audio.file), worker });
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : "unknown failure";
  } finally {
    await sink.dispose?.();
    await engine.dispose?.();
    await cache.dispose();
    writeFileSync(join(out, "summary.json"), JSON.stringify({ profile: args.profile, rows, requestedDeviceUsed, diagnostics, failure }, null, 2) + "\n", { flag: "wx" });
  }
  console.log(JSON.stringify({ profile: args.profile, count: rows.length, requestedDeviceUsed, failure }));
  if (failure || !requestedDeviceUsed) process.exitCode = 1;
}

if (import.meta.main) await main();
