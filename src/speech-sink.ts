import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Selection } from "./final-response";
import { type Language } from "./speech-text";
import { createNarrationPlan } from "./markdown-narration";
import { defaultNarrationPolicies, flattenNarrationPlan, type NarrationPlan } from "./narration-plan";
import type { AudioStore } from "./audio-cache";
import { modelDevices, narrationStats, type ModelDevices, type AudioStatus, type NarrationStats } from "./repeat-control";

export type SpeechProcess = {
  /** One whole per-worker snapshot, available only after successful synthesis. */
  devices?: () => ModelDevices | undefined;
  exited: Promise<number>;
  kill(): void;
  /**
   * Optional capability of a controllable playback. Resolves true once the audio is frozen in place (same
   * file, same position, `exited` still pending). Resolves false when this playback cannot be paused (for
   * example the one-shot SoundPlayer fallback) or the freeze failed; the caller then stops it with `kill()`.
   * A handle without these methods keeps the original contract and is treated as not pausable.
   */
  pause?(): Promise<boolean>;
  /** Continues a playback frozen by `pause()`. Resolves false when it could not be continued. */
  resume?(): Promise<boolean>;
};
export type Spawn = (args: string[], stdin: string) => SpeechProcess;
export type Engine = ((text: string, language: Language) => SpeechProcess) & {
  workerSnapshot?: () => import("./narration-worker").WorkerSnapshot;
  /** Retire owned model processes without permanently disabling the engine. */
  release?: () => void;
  dispose?: () => Promise<void>;
  synthesize?: (text: string, language: Language, wav: string) => SpeechProcess;
  synthesizePlan?: (plan: NarrationPlan, wav: string) => SpeechProcess;
  warmup?: (plan: NarrationPlan, wav: string) => SpeechProcess | undefined;
  speakPlan?: (plan: NarrationPlan) => SpeechProcess;
};
export type SpeechSink = ((selection: Selection) => Promise<void>) & {
  stop(): void;
  warmup?: () => Promise<void>;
  /**
   * Cancels narration that belongs to one session: its queued jobs and, only when it is the active job, the
   * current synthesis or playback. Other sessions keep their place and the cache is not forgotten.
   */
  stopSession?: (sessionID: string) => void;
  /**
   * Freezes the active cached playback in place (real pause) and cancels everything that has no audio yet:
   * queued jobs and a synthesis in flight. A playback that cannot be frozen is stopped instead.
   */
  pause?: () => void;
  /** Continues a playback frozen by `pause()`; a harmless no-op when nothing is paused. */
  resume?: () => void;
  repeat?: (sessionID: string, revision: number, expires?: number) => Promise<void>;
  status?: () => AudioStatus | undefined;
  devices?: (sessionID: string) => ModelDevices | undefined;
  /** Timings of the latest synthesized narration of that session; cleared whenever devices are. */
  stats?: (sessionID: string) => NarrationStats | undefined;
  removeSession?: (sessionID: string) => void;
  /** Unloads the persistent narration model (frees RAM/VRAM) without touching queued jobs or cached audio. */
  release?: () => void;
  dispose?: () => Promise<void>;
};
export type SpeechSinkOptions = {
  /** Preferred: a full engine (e.g. Piper). Takes precedence over `spawn`. */
  engine?: Engine;
  /** Windows SAPI fallback, driven through PowerShell. */
  spawn?: Spawn;
  enabled?: boolean;
  maxPending?: number;
  timeoutMs?: number;
  /**
   * Backstop for the cached-audio player alone. Defaults to `timeoutMs`. A persistent player watches its own
   * playback by duration, so the live wiring raises this to a generous safety net instead of a fixed 120 s.
   */
  playbackTimeoutMs?: number;
  /** Time a playback handle gets to acknowledge `pause()`/`resume()` before it is stopped instead. */
  pauseTimeoutMs?: number;
  maxLength?: number;
  narrationLanguage?: Language | (() => Language);
  preparePlan?: (...args: Parameters<typeof createNarrationPlan>) => NarrationPlan | Promise<NarrationPlan>;
  onDiagnostic?: (code: string) => void;
  onError?: (error: unknown) => void;
  cache?: AudioStore;
  player?: (wav: string) => SpeechProcess;
  isPaused?: () => boolean;
  isEnabled?: () => boolean;
  now?: () => number;
  /** Relevant engine/backend/settings identity, observed on admission, completion and status reads. */
  deviceIdentity?: () => string;
};

// Text arrives on stdin (UTF-8) so it is never parsed as PowerShell code.
// The language is one of two fixed literals chosen by detectLanguage.
function script(language: Language, wav?: string): string {
  return [
    "$ErrorActionPreference='Stop'",
    "[Console]::InputEncoding=[System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Speech",
    `$lang='${language}'`,
    "$text=[Console]::In.ReadToEnd()",
    "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "try{",
    "$v=$s.GetInstalledVoices()|Where-Object{$_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $lang}|Select-Object -First 1",
    "if($v){$s.SelectVoice($v.VoiceInfo.Name)}",
    ...(wav ? [`$s.SetOutputToWaveFile('${quotePath(wav)}')`] : []),
    "$s.Speak($text)",
    "}finally{$s.Dispose()}",
  ].join(";");
}

export const windowsSpawn: Spawn = (args, stdin) => {
  const child = nodeSpawn("powershell.exe", args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin, "utf8");
  return { exited, kill: () => { child.kill(); } };
};

/** Windows SAPI through PowerShell; the last-resort engine. */
export function sapiEngine(spawn: Spawn = windowsSpawn): Engine {
  const engine: Engine = (text, language) => spawn(["-NoProfile", "-NonInteractive", "-Command", script(language)], text);
  engine.synthesize = (text, language, wav) => spawn(["-NoProfile", "-NonInteractive", "-Command", script(language, wav)], text);
  return engine;
}

const quotePath = (value: string) => value.replace(/'/g, "''");
export function playWav(wav: string, spawn: Spawn = windowsSpawn): SpeechProcess {
  const script = `$ErrorActionPreference='Stop';$p=New-Object System.Media.SoundPlayer '${quotePath(wav)}';try{$p.PlaySync()}finally{$p.Dispose()}`;
  return spawn(["-NoProfile", "-NonInteractive", "-Command", script], "");
}

type Job = { sessionID: string; messageID?: string; plan?: NarrationPlan; warmup?: boolean; revision?: number; expires?: number; receivedAt?: number; done: () => void };

/** Best-effort WAV duration from the RIFF header (fmt byte rate and data size); undefined when unreadable. */
export function wavDurationMs(file: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(4096), size = readSync(fd, head, 0, head.length, 0);
    if (size < 12 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") return undefined;
    let byteRate = 0;
    for (let at = 12; at + 8 <= size;) {
      const id = head.toString("latin1", at, at + 4), length = head.readUInt32LE(at + 4);
      if (id === "fmt " && at + 20 <= size) byteRate = head.readUInt32LE(at + 16);
      if (id === "data") {
        // Streaming writers may leave the size at 0 or 0xFFFFFFFF: fall back to the real file length.
        const real = statSync(file).size - (at + 8);
        const bytes = length === 0 || length === 0xFFFFFFFF || length > real ? real : length;
        return byteRate > 0 ? Math.round(bytes / byteRate * 1000) : undefined;
      }
      at += 8 + length + (length & 1);
    }
  } catch {} finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
  return undefined;
}

/** The process the pump is waiting on, with its backstop timer under the sink's control. */
type Active = { proc: SpeechProcess; audible: boolean; arm(): void; disarm(): void };
/** A cached playback that was asked to pause. It stays the owner of its audio until it ends or is stopped. */
type Frozen = {
  active: Active;
  /** The host acknowledged the freeze and the audio has not been continued since. */
  paused: boolean;
  /** Latest requested direction; the backstop is only re-armed when no further pause is pending. */
  want: boolean;
  /** Serializes pause/resume requests so they reach the handle in the order they were made. */
  ops: Promise<void>;
  /** Cancels the acknowledgement wait in flight (used when the playback is stopped meanwhile). */
  abort?: () => void;
};
type Ack = "ok" | "declined" | "failed" | "aborted";

export function createSpeechSink(options: SpeechSinkOptions = {}): SpeechSink {
  const spawn = options.spawn ?? windowsSpawn;
  const engine: Engine = options.engine ?? sapiEngine(spawn);
  const maxPending = options.maxPending ?? 2;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pauseTimeoutMs = options.pauseTimeoutMs ?? 3_000;
  const report = (error: unknown) => { try { options.onError?.(error); } catch {} };
  const diagnostic = (code: string) => { try { options.onDiagnostic?.(code); } catch {} };
  let reducedReported = false;
  const reduced = () => { if (!reducedReported) { reducedReported = true; diagnostic("reduced-pronunciation:text-only-engine"); } };
  const queue: Job[] = [];
  const preparations = new Set<{ sessionID: string; cancelled: boolean }>();
  let current: Active | undefined;
  let frozen: Frozen | undefined;
  let running = false;
  let generation = 0;
  let disposed = false;
  let deviceStatus: { sessionID: string; snapshot: ModelDevices } | undefined;
  // Published as soon as playback is requested (not at its end) and dropped with the devices it was measured on.
  let statsStatus: { sessionID: string; stats: NarrationStats } | undefined;
  let deviceIdentity = options.deviceIdentity?.();
  let activeSession: string | undefined;
  let idle = Promise.resolve();
  const cache = options.cache;
  const paused = () => options.isPaused?.() ?? false;
  // Observing Off permanently invalidates pending work; On never revives that generation.
  const enabled = () => {
    const identity = options.deviceIdentity?.();
    if (identity !== deviceIdentity) { deviceIdentity = identity; invalidate(false); }
    const on = options.enabled !== false && (options.isEnabled?.() ?? true);
    if (!on) sink.stop();
    return on;
  };
  const now = options.now ?? Date.now;

  /** `audible` marks the cached-audio playback, the only process that can be frozen instead of stopped. */
  async function run(proc: SpeechProcess, limitMs = timeoutMs, audible = false): Promise<number> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => { if (timer) clearTimeout(timer); timer = undefined; };
    const arm = () => {
      disarm();
      timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, limitMs);
    };
    const active: Active = { proc, audible, arm, disarm };
    current = active;
    arm();
    // A predicate has no notification channel. Observe it even while playback is frozen.
    const gate = options.isEnabled || options.deviceIdentity ? setInterval(() => {
      try { enabled(); } catch (error) { report(error); sink.stop(); }
    }, 20) : undefined;
    try {
      const code = await proc.exited;
      if (timedOut) throw new Error("speech process timed out");
      return code;
    } finally {
      if (gate) clearInterval(gate);
      disarm();
      if (frozen?.active === active) { frozen.abort?.(); frozen = undefined; }
      current = undefined;
    }
  }

  /** Waits for a pause/resume acknowledgement without ever hanging: a silent or throwing handle is "failed". */
  function acknowledge(f: Frozen, call: () => Promise<boolean>): Promise<Ack> {
    return new Promise<Ack>((resolve) => {
      let finished = false;
      const end = (value: Ack) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (f.abort === abort) f.abort = undefined;
        resolve(value);
      };
      const abort = () => end("aborted");
      const timer = setTimeout(() => end("failed"), pauseTimeoutMs);
      f.abort = abort;
      let result: Promise<boolean>;
      try { result = call(); } catch { end("failed"); return; }
      result.then((ok) => end(ok === true ? "ok" : "declined"), () => end("failed"));
    });
  }

  /** A playback that cannot be frozen or continued is stopped: never hang the queue or hold the file. */
  function degrade(f: Frozen, reason?: string): void {
    if (frozen === f) frozen = undefined;
    generation++;                      // this playback is cancelled, so its late exit is not a player failure
    if (reason) report(new Error(reason));
    try { f.active.proc.kill(); } catch {}
  }

  async function freeze(f: Frozen): Promise<void> {
    if (!enabled() || frozen !== f || f.paused) return;
    f.active.disarm();                 // a frozen playback is not bounded by the backstop
    const result = await acknowledge(f, () => f.active.proc.pause!());
    if (!enabled() || frozen !== f) return;
    if (result === "ok") { f.paused = true; return; }
    // "declined" is the normal answer of a playback that cannot pause (e.g. fallback), so it is not an error.
    degrade(f, result === "failed" ? "player did not acknowledge pause; playback stopped" : undefined);
  }

  async function thaw(f: Frozen): Promise<void> {
    if (!enabled() || frozen !== f || !f.paused) return;
    const result = await acknowledge(f, () => f.active.proc.resume!());
    if (!enabled() || frozen !== f) return;
    if (result !== "ok") { degrade(f, "player did not acknowledge resume; playback stopped"); return; }
    f.paused = false;
    if (!f.want) f.active.arm();       // fresh budget: the time spent paused is not counted
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const job = queue.shift()!;
        const mine = generation;
        let candidate: string | undefined;
        let release: (() => void) | undefined;
        let snapshot: ModelDevices | undefined;
        let measured: { receivedAt: number; prepMs: number; synthMs: number; chars: number } | undefined;
        activeSession = job.warmup ? undefined : job.sessionID;
        const valid = () => enabled() && !disposed && mine === generation && (job.warmup || !paused()) && (job.expires === undefined || job.expires > now());
        try {
          if (!valid()) continue;
          if (job.warmup && cache && job.plan) {
            candidate = cache.candidate();
            release = cache.hold(candidate);
            const proc = engine.warmup?.(job.plan, candidate);
            if (proc && await run(proc) !== 0 && valid()) diagnostic("warmup-failed");
            continue; // Never promote the scratch WAV or start the player.
          }
          if (job.plan !== undefined) { deviceStatus = undefined; statsStatus = undefined; }
          if (cache) {
            if (job.plan !== undefined) {
              if (!engine.synthesizePlan && !engine.synthesize) throw new Error("Engine cannot produce cached audio");
              candidate = cache.candidate();
              release = cache.hold(candidate);
              if (!engine.synthesizePlan) reduced();
              if (!valid()) continue;
              const synthStart = now();
              const proc = engine.synthesizePlan ? engine.synthesizePlan(job.plan, candidate)
                : engine.synthesize!(flattenNarrationPlan(job.plan), job.plan.defaultLanguage, candidate);
              const code = await run(proc);
              if (code !== 0) throw new Error(`synthesis process exited with code ${code}`);
              const synthEnd = now();
              if (!valid()) continue;
              snapshot = modelDevices(proc.devices?.());
              if (!valid()) continue;
              if (!cache.promote(candidate, job.sessionID, job.messageID)) throw new Error("Invalid generated audio");
              candidate = undefined;
              release(); release = undefined;
              const received = job.receivedAt ?? synthStart;
              measured = { receivedAt: received, prepMs: synthStart - received, synthMs: synthEnd - synthStart,
                chars: flattenNarrationPlan(job.plan).length };
            }
            const audio = cache.current();
            if (!valid() || !audio || audio.sessionID !== job.sessionID ||
                (job.revision !== undefined && audio.revision !== job.revision)) continue;
            release = cache.hold(audio.file);
            // Playback is requested here: this is the closest observable point to first audio.
            if (measured) {
              const stats = narrationStats({ ...measured, totalMs: now() - measured.receivedAt, audioMs: wavDurationMs(audio.file) });
              if (stats) statsStatus = { sessionID: job.sessionID, stats };
            }
            const code = await run((options.player ?? playWav)(audio.file), options.playbackTimeoutMs ?? timeoutMs, true);
            if (code === 0 && valid() && snapshot) deviceStatus = { sessionID: job.sessionID, snapshot };
            if (code !== 0 && valid()) report(new Error(`player exited with code ${code}`));
          } else if (job.plan !== undefined) {
            if (!engine.speakPlan) reduced();
            if (!valid()) continue;
            const proc = engine.speakPlan ? engine.speakPlan(job.plan)
              : engine(flattenNarrationPlan(job.plan), job.plan.defaultLanguage);
            const code = await run(proc);
            if (code === 0 && valid()) {
              snapshot = modelDevices(proc.devices?.());
              if (valid()) deviceStatus = { sessionID: job.sessionID, snapshot };
            }
            if (code !== 0 && valid()) report(new Error(`speech process exited with code ${code}`));
          }
        } catch (error) {
          if (mine === generation) {
            if (job.warmup) diagnostic("warmup-failed"); else report(error);
          }
        } finally {
          if (candidate) cache?.discard(candidate);
          release?.();
          activeSession = undefined;
          job.done();
        }
      }
    } finally {
      running = false;
    }
  }

  const sink = (async (selection: Selection) => {
    if (disposed || !enabled() || paused()) return;
    const mine = generation;
    const receivedAt = now();
    const preparation = { sessionID: selection.sessionID, cancelled: false };
    preparations.add(preparation);
    let plan: NarrationPlan;
    try {
      const language = typeof options.narrationLanguage === "function" ? options.narrationLanguage() : options.narrationLanguage ?? "es";
      const policy = options.maxLength === undefined ? defaultNarrationPolicies : {
        ...defaultNarrationPolicies, maxNarrationLength: Math.min(4000, options.maxLength),
      };
      const prepared = (options.preparePlan ?? createNarrationPlan)(selection.text, language, policy);
      plan = prepared instanceof Promise ? await prepared : prepared;
      if (disposed || !enabled() || mine !== generation || paused()) return;
      if (plan.outcome !== "complete") diagnostic(`narration-limit:${plan.outcome}`);
      if (plan.outcome === "unsplittable") throw new Error("Narration contains an unsplittable technical unit");
    } catch (error) { report(error); return Promise.resolve(); }
    finally { preparations.delete(preparation); }
    // Preparation callbacks/diagnostics may invalidate this selection synchronously.
    if (preparation.cancelled || disposed || !enabled() || mine !== generation || paused() || !flattenNarrationPlan(plan)) return;
    return new Promise<void>((resolve) => {
      while (queue.length >= maxPending) queue.shift()!.done();
      queue.push({ sessionID: selection.sessionID, messageID: selection.messageID, plan, receivedAt, done: resolve });
      if (!running) idle = pump();
    });
  }) as SpeechSink;

  sink.warmup = async () => {
    // Silent preparation is allowed while paused: it makes no sound, and Resume then finds the voice loaded.
    if (disposed || !enabled() || running || !cache || !engine.warmup) return;
    try {
      const lang = typeof options.narrationLanguage === "function" ? options.narrationLanguage() : options.narrationLanguage ?? "es";
      const plan = createNarrationPlan(lang === "es" ? "Esta frase prepara la voz antes de leer la primera respuesta."
        : "This sentence prepares the voice before reading the first response.", lang);
      await new Promise<void>(done => {
        queue.push({ sessionID: "", plan, warmup: true, done });
        idle = pump();
      });
    } catch { diagnostic("warmup-failed"); }
  };

  /** Cancels the active job. A stopped playback is discarded even when frozen: it is never resumed, and
   *  killing it lets the pump close the file and release the cache hold. */
  const cancelActive = () => {
    generation++;
    const f = frozen;
    frozen = undefined;
    f?.abort?.();
    try { current?.proc.kill(); } catch {}
  };
  const invalidate = (releaseWorker: boolean) => {
    deviceStatus = undefined; statsStatus = undefined;
    while (queue.length > 0) queue.shift()!.done();
    cancelActive();
    // Settings changes invalidate outcomes, not idle models. The engine separately compares immutable
    // runtime/asset identities on the next admission; voice/rate/tone alone must not trigger a reload.
    if (releaseWorker) { try { engine.release?.(); } catch (error) { report(error); } }
  };
  sink.stop = () => invalidate(true);
  sink.release = () => { try { engine.release?.(); } catch (error) { report(error); } };
  // Jobs read the generation when they start, so queued jobs of other sessions are not invalidated by the bump.
  sink.stopSession = (sessionID) => {
    if (deviceStatus?.sessionID === sessionID) deviceStatus = undefined;
    if (statsStatus?.sessionID === sessionID) statsStatus = undefined;
    for (const preparation of preparations) if (preparation.sessionID === sessionID) preparation.cancelled = true;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.sessionID === sessionID) queue.splice(i, 1)[0]!.done();
    if (activeSession === sessionID) cancelActive();
  };
  /**
   * Real pause. What can be held is held: the active cached playback keeps its place, its job and its cache
   * hold. What has no audio yet cannot be held and is cancelled: queued jobs are dropped and a synthesis in
   * flight is killed (generation bump, as in stop()). A playback that cannot pause (SoundPlayer fallback,
   * a handle without pause support) is stopped instead, and resume() then has nothing to do.
   */
  sink.pause = () => {
    if (!enabled()) return;
    while (queue.length > 0) queue.shift()!.done();
    const active = current;
    if (disposed) return;
    for (const preparation of preparations) preparation.cancelled = true;
    if (!active) { sink.stop(); return; }
    if (!active.audible || !active.proc.pause || !active.proc.resume) { sink.stop(); return; }
    let f = frozen?.active === active ? frozen : undefined;
    if (!f) { f = { active, paused: false, want: true, ops: Promise.resolve() }; frozen = f; }
    f.want = true;
    active.disarm();
    const target = f;
    target.ops = target.ops.then(() => freeze(target)).catch(() => {});   // one failed step must not wedge the chain
  };
  sink.resume = () => {
    if (!enabled()) return;
    const f = frozen;
    if (!f) return;
    f.want = false;
    f.ops = f.ops.then(() => thaw(f)).catch(() => {});
  };
  sink.status = () => {
    if (!enabled()) return;
    const audio = cache?.current();
    return !disposed && options.enabled !== false && audio ? { sessionID: audio.sessionID, revision: audio.revision,
      ...(audio.messageID === undefined ? {} : { messageID: audio.messageID }) } : undefined;
  };
  sink.devices = (sessionID) => {
    if (!enabled() || disposed || deviceStatus?.sessionID !== sessionID) return;
    return modelDevices(deviceStatus.snapshot);
  };
  sink.stats = (sessionID) => {
    if (!enabled() || disposed || statsStatus?.sessionID !== sessionID) return;
    return narrationStats(statsStatus.stats);
  };
  sink.repeat = (sessionID, revision, expires) => {
    const audio = sink.status?.();
    if (disposed || paused() || (expires !== undefined && expires <= now()) || !audio || audio.sessionID !== sessionID || audio.revision !== revision) return Promise.resolve();
    while (queue.length > 0) queue.shift()!.done();
    cancelActive(); // Replaying retained audio does not produce a new model outcome.
    return new Promise<void>((resolve) => {
      queue.push({ sessionID, revision, expires, done: resolve });
      if (!running) idle = pump();
    });
  };
  sink.removeSession = (sessionID) => {
    sink.stopSession!(sessionID);
    cache?.forget(sessionID);
  };
  sink.dispose = async () => {
    disposed = true;
    sink.stop();
    cache?.dispose();
    await engine.dispose?.();
    await idle;
    cache?.dispose();
  };
  return sink;
}
