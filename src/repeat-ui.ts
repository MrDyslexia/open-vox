import { randomUUID } from "node:crypto";
import { CONTROL_TTL, decodeCommand, encodeCommand, nextPlaybackSpeed, profileAction, speedAction,
  type ControlAction, type ControlMessage, type PlaybackSpeed, type ModelDevice, type NarrationStats, type RuntimeProfile } from "./repeat-control";

/** Confirmed instance state only; undefined is neutral, never an optimistic On/Off. */
export type SidebarView = { paused: boolean | undefined; enabled: boolean | undefined; canControl: boolean; canRepeat: boolean; canSpeak?: boolean; playbackSpeed: PlaybackSpeed | undefined; lidDevice?: ModelDevice; kokoroDevice?: ModelDevice;
  runtimeProfile?: RuntimeProfile; gpuAvailable?: boolean; gpuReason?: string; stats?: NarrationStats };
const sameStats = (a?: NarrationStats, b?: NarrationStats) => a === b ||
  (!!a && !!b && a.prepMs === b.prepMs && a.synthMs === b.synthMs && a.totalMs === b.totalMs && a.chars === b.chars && a.audioMs === b.audioMs);

const seconds = (ms: number) => ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
/** Lines of the collapsible Stats block; the first is the one-line summary shown while collapsed. */
export const statsLines = (stats: NarrationStats | undefined): { summary: string; rows: string[] } => {
  if (!stats) return { summary: "no data yet", rows: ["No narration measured yet"] };
  const rate = stats.synthMs > 0 ? `${Math.round(stats.chars / (stats.synthMs / 1000))} chars/s` : undefined;
  const realtime = stats.audioMs && stats.synthMs > 0 ? `${(stats.audioMs / stats.synthMs).toFixed(1)}x realtime` : undefined;
  return { summary: `${seconds(stats.totalMs)} to audio`, rows: [
    `To audio: ${seconds(stats.totalMs)}`,
    `Preparation: ${seconds(stats.prepMs)}`,
    `Synthesis: ${seconds(stats.synthMs)}`,
    ...(stats.audioMs !== undefined ? [`Audio: ${seconds(stats.audioMs)}`] : []),
    `Text: ${stats.chars} chars${rate ? ` · ${rate}` : ""}`,
    ...(realtime ? [`Speed: ${realtime}`] : []),
  ] };
};
/** Plain-language meaning of every Stats figure, shown by the Details dialog next to the current values. */
export const statsDetails = (stats: NarrationStats | undefined, view: Pick<SidebarView, "lidDevice" | "kokoroDevice"> = {}): string => {
  const value = (text: string | undefined) => text ?? "no data yet";
  const rate = stats && stats.synthMs > 0 ? `${Math.round(stats.chars / (stats.synthMs / 1000))} chars/s` : undefined;
  const realtime = stats?.audioMs && stats.synthMs > 0 ? `${(stats.audioMs / stats.synthMs).toFixed(1)}x realtime` : undefined;
  const entry = (name: string, current: string | undefined, meaning: string) => `${name}: ${value(current)}\n  ${meaning}`;
  return [
    deviceLabel(view) + "\n  Where each model runs. LID detects the language of each fragment; Kokoro generates the voice. Pending means no narration has run yet.",
    entry("To audio", stats && seconds(stats.totalMs), "Time from the response reaching Open-Vox until playback is requested: Preparation + Synthesis. It excludes the player's own startup."),
    entry("Preparation", stats && seconds(stats.prepMs), "Cleaning and splitting the text for narration (Markdown, language) plus any wait in the queue."),
    entry("Synthesis", stats && seconds(stats.synthMs), "Time the voice engine took to generate the audio. The first narration includes loading the model, so it is slower."),
    entry("Audio", stats?.audioMs !== undefined ? seconds(stats.audioMs) : undefined, "Length of the generated audio, read from the file."),
    entry("Text", stats && `${stats.chars} chars${rate ? ` · ${rate}` : ""}`, "Characters narrated, and how many were synthesized per second."),
    entry("Speed", realtime, "Seconds of audio produced per second of synthesis. Above 1x means it generates faster than it plays."),
    "Figures refer to the latest narration of this session. Repeating cached audio keeps them; nothing is saved to disk.",
  ].join("\n\n");
};
export const sameView = (a: SidebarView, b: SidebarView) =>
  a.paused === b.paused && a.enabled === b.enabled && a.canControl === b.canControl && a.canRepeat === b.canRepeat &&
  a.playbackSpeed === b.playbackSpeed && a.canSpeak === b.canSpeak &&
  a.lidDevice === b.lidDevice && a.kokoroDevice === b.kokoroDevice && sameStats(a.stats, b.stats) &&
  a.runtimeProfile === b.runtimeProfile && a.gpuAvailable === b.gpuAvailable && a.gpuReason === b.gpuReason;

/** Compact CPU/GPU control below the device row: confirmed profile only; GPU unavailable mutes CPU. */
export const profileToggle = (view: SidebarView): { label: "CPU" | "GPU" | "CPU/GPU"; muted: boolean; clickable: boolean } => ({
  label: view.runtimeProfile === "cuda13" ? "GPU" : view.runtimeProfile === "cpu" ? "CPU" : "CPU/GPU",
  muted: view.runtimeProfile === undefined || (view.runtimeProfile === "cpu" && view.gpuAvailable !== true),
  clickable: view.canControl && view.runtimeProfile !== undefined,
});

export const deviceLabel = (view: Pick<SidebarView, "lidDevice" | "kokoroDevice">) => {
  const label = (device: ModelDevice | undefined) => device === "cpu" ? "CPU" : device === "gpu" ? "GPU" : "Pending";
  return `LID: ${label(view.lidDevice)} · Kokoro: ${label(view.kokoroDevice)}`;
};

export const canPause = (view: SidebarView) => view.canControl && view.enabled === true;
/** Rate cycling also requires a confirmed value; paused playback still accepts it. */
export const canSetSpeed = (view: SidebarView) => canPause(view) && view.playbackSpeed !== undefined;
/** Confirmed stored preference, not audible host acknowledgment; neutral until discovered. */
export const speedLabel = (speed: PlaybackSpeed | undefined) => speed === undefined ? "Speed" : `${speed.toFixed(1)}x`;
export const serviceIcon = (view: SidebarView): { tone: "on" | "off" | "unknown"; clickable: boolean } => ({
  tone: view.enabled === undefined ? "unknown" : view.enabled ? "on" : "off",
  clickable: view.enabled !== undefined && view.canControl,
});

type UiClient = { tui: { publish(parameters: {
  directory: string;
  body: { type: "tui.command.execute"; properties: { command: string } };
}, options: { signal: AbortSignal }): Promise<{ data?: boolean; error?: unknown }> } };

/** v2 SDK preserves the event under body; flattened type/properties are not a publish payload. */
export async function publishAttached(client: UiClient, directory: string, command: string): Promise<void> {
  const result = await client.tui.publish({ directory, body: { type: "tui.command.execute", properties: { command } } },
    { signal: AbortSignal.timeout(CONTROL_TTL) });
  if (result.error || !result.data) throw new Error("Control transport failed");
}

export function buttonHandlers(action: () => void, disabled: () => boolean = () => false, onRelease = false) {
  const guarded = () => { if (!disabled()) action(); };
  return { onMouseDown: onRelease ? undefined : guarded, onMouseUp: onRelease ? guarded : undefined };
}

/** Subscribe first; settle correlated replies before accepting a single unambiguous instance. */
export function createRepeatUi(options: {
  subscribe: (receive: (command: string) => void) => () => void;
  publish: (command: string) => Promise<void>;
  onChange: () => void;
  now?: () => number;
  id?: () => string;
}) {
  const now = options.now ?? Date.now, id = options.id ?? randomUUID;
  let pending: { challenge: string; sessionID: string; expires: number; settle: number; reply?: ControlMessage } | undefined;
  let status: ControlMessage | undefined;
  let conflict = false, disposed = false, sending = false, discovering = false;
  async function send(command: string): Promise<void> {
    if (disposed || sending) return;
    sending = true;
    try { await options.publish(command); }
    finally { sending = false; if (!disposed) options.onChange(); }
  }
  const off = options.subscribe((command) => {
    const m = decodeCommand(command);
    if (disposed || m?.kind !== "status") return;
    if (!pending || m.challenge !== pending.challenge || m.sessionID !== pending.sessionID ||
        m.expires !== pending.expires || m.expires <= now()) return;
    if ((pending.reply && pending.reply.instance !== m.instance) ||
        (status && status.expires > now() && status.instance !== m.instance))
      conflict = true;
    pending.reply = m;
    if (conflict) status = undefined;
    // The accepted instance reports its latest pause/audio state right away (restrictions must not wait
    // for settlement); the lease keeps its original expiry, so only a settled reply can extend it.
    else if (status && status.expires > now() && status.instance === m.instance)
      status = { ...status, paused: m.paused, enabled: m.enabled, playbackSpeed: m.playbackSpeed,
        revision: m.revision, messageID: m.messageID, busy: m.busy,
        lidDevice: m.lidDevice, kokoroDevice: m.kokoroDevice, stats: m.stats,
        runtimeProfile: m.runtimeProfile, gpuAvailable: m.gpuAvailable, gpuReason: m.gpuReason };
    options.onChange();
  });
  /** The confirmed status for this session, or undefined when nothing validated and unexpired exists. */
  const confirmed = (sessionID: string) => {
    // Renewal candidates earn their own settlement; the accepted lease keeps its original expiry.
    if (!disposed && !discovering && !conflict && pending?.reply && now() >= pending.settle && pending.expires > now())
      status = pending.reply;
    return !disposed && !conflict && !!status && status.sessionID === sessionID && status.expires > now()
      ? status : undefined;
  };
  const view = (sessionID: string): SidebarView => {
    const current = confirmed(sessionID);
    return {
      paused: current ? current.paused === true : undefined,
      enabled: current ? current.enabled !== false : undefined,
      playbackSpeed: current ? current.playbackSpeed ?? 1 : undefined,
      ...(current?.enabled !== false && current?.lidDevice ? { lidDevice: current.lidDevice } : {}),
      ...(current?.enabled !== false && current?.kokoroDevice ? { kokoroDevice: current.kokoroDevice } : {}),
      ...(current?.enabled !== false && current?.stats ? { stats: current.stats } : {}),
      // Profile is shared config, shown even while this instance is Off.
      ...(current?.runtimeProfile ? { runtimeProfile: current.runtimeProfile, gpuAvailable: current.gpuAvailable === true } : {}),
      ...(current?.runtimeProfile && current.gpuReason ? { gpuReason: current.gpuReason } : {}),
      canControl: !!current && !sending,
      canRepeat: !!current && !sending && current.enabled !== false && !current.paused && current.revision! > 0,
      canSpeak: !!current && !sending && current.enabled !== false && !current.paused && !current.busy &&
        !!current.messageID && current.revision === 0,
    };
  };
  const available = (sessionID: string) => view(sessionID).canRepeat;
  const refresh = (sessionID: string) => {
    if (disposed) return;
    // Route/session invalidation must not wait for an outstanding transport operation.
    if (!sessionID || (pending && pending.sessionID !== sessionID)) {
      pending = undefined; status = undefined; conflict = false; options.onChange();
    }
    if (!sessionID || discovering || sending) return;
    if (pending?.sessionID === sessionID && pending.expires > now() + 400) return;
    pending = { challenge: id(), sessionID, expires: now() + CONTROL_TTL, settle: now() + 250 };
    conflict = false;
    const challenge = pending.challenge;
    const command = encodeCommand({ kind: "hello", challenge, sessionID, expires: pending.expires });
    discovering = true;
    void (async () => {
      try { await options.publish(command); }
      catch {
        if (pending?.challenge === challenge) { status = undefined; conflict = true; }
      } finally { discovering = false; if (!disposed) options.onChange(); }
    })();
    options.onChange();
  };
  /** Publishes one control action to the confirmed instance, never optimistic and never concurrent. */
  async function control(sessionID: string, action: ControlAction): Promise<void> {
    const target = confirmed(sessionID);
    if (!target || sending) return;
    try {
      await send(encodeCommand({ kind: "control", instance: target.instance, sessionID, action,
        requestID: id(), expires: now() + CONTROL_TTL }));
    } catch { status = undefined; conflict = true; if (!disposed) options.onChange(); return; }
    // Drop the in-flight challenge so the existing refresh path asks for a fresh status right away;
    // a late reply to the old challenge can no longer be accepted.
    pending = undefined;
    refresh(sessionID);
  }
  return {
    available,
    view,
    refresh,
    control,
    /** Sends the explicit opposite of the CONFIRMED pause state; with no confirmation it does nothing. */
    async togglePause(sessionID: string): Promise<void> {
      const { paused, enabled } = view(sessionID);
      if (paused === undefined || enabled !== true) return;
      await control(sessionID, paused ? "resume" : "pause");
    },
    /** Request the opposite confirmed service state, including On while Off; never optimistic. */
    async toggleEnabled(sessionID: string): Promise<void> {
      const enabled = view(sessionID).enabled;
      if (enabled === undefined) return;
      await control(sessionID, enabled ? "disable" : "enable");
    },
    /** Publish the next explicit target from confirmed state; an unconfirmed click never advances it. */
    async cycleSpeed(sessionID: string): Promise<void> {
      const current = view(sessionID);
      if (!canSetSpeed(current)) return;
      await control(sessionID, speedAction(nextPlaybackSpeed(current.playbackSpeed)));
    },
    /**
     * Requests the opposite confirmed profile. CPU is always requested; GPU only when the instance
     * reported it available, otherwise nothing is sent and the reason is returned for a toast.
     * Undefined when there is no confirmed profile to toggle.
     */
    async toggleProfile(sessionID: string): Promise<{ refused?: string } | undefined> {
      const current = view(sessionID);
      if (!profileToggle(current).clickable) return undefined;
      if (current.runtimeProfile === "cpu" && current.gpuAvailable !== true)
        return { refused: current.gpuReason ?? "GPU is not available." };
      await control(sessionID, profileAction(current.runtimeProfile === "cuda13" ? "cpu" : "cuda13"));
      return {};
    },
    async repeat(sessionID: string): Promise<void> {
      if (!available(sessionID)) return;
      try {
        await send(encodeCommand({ kind: "repeat", instance: status!.instance, sessionID,
          messageID: status!.messageID, revision: status!.revision, requestID: id(), expires: now() + CONTROL_TTL }));
      } catch { status = undefined; conflict = true; if (!disposed) options.onChange(); }
    },
    async speak(sessionID: string): Promise<void> {
      const target = confirmed(sessionID);
      if (!target || !view(sessionID).canSpeak) return;
      try {
        await send(encodeCommand({ kind: "speak", instance: target.instance, sessionID,
          messageID: target.messageID, revision: 0, requestID: id(), expires: now() + CONTROL_TTL }));
      } catch { status = undefined; conflict = true; if (!disposed) options.onChange(); return; }
      pending = undefined;
      refresh(sessionID);
    },
    dispose() { disposed = true; pending = undefined; status = undefined; off(); },
  };
}
