import { win32 } from "node:path";
import { appHome, nodeConfigFs, type ConfigFs } from "./config";
import { isPlaybackSpeed, type PlaybackSpeed } from "./repeat-control";

/**
 * Plugin controls that survive a restart: Pause, Off/On and the playback rate. They are stored apart from
 * `config.json` (whose writer drops unknown keys) and follow the last writer, i.e. the most recently active session.
 */
export type RuntimeState = { paused: boolean; enabled: boolean; playbackSpeed: PlaybackSpeed };
export const DEFAULT_RUNTIME_STATE: RuntimeState = { paused: false, enabled: true, playbackSpeed: 1 };

export const runtimeStatePath = (env: Record<string, string | undefined> = process.env) => win32.join(appHome(env), "runtime-state.json");

/** Tolerant parser: each invalid field falls back to its default; Off is never also paused. */
export function parseRuntimeState(raw: unknown): RuntimeState {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const enabled = typeof input.enabled === "boolean" ? input.enabled : DEFAULT_RUNTIME_STATE.enabled;
  return {
    paused: enabled && input.paused === true,
    enabled,
    playbackSpeed: isPlaybackSpeed(input.playbackSpeed) ? input.playbackSpeed : DEFAULT_RUNTIME_STATE.playbackSpeed,
  };
}

export function readRuntimeState(path: string = runtimeStatePath(), fs: ConfigFs = nodeConfigFs): RuntimeState {
  try { return parseRuntimeState(JSON.parse(fs.read(path))); } catch { return DEFAULT_RUNTIME_STATE; }
}

/** Merges one change into the latest stored state, so concurrent instances only overwrite what they changed. */
export function writeRuntimeState(patch: Partial<RuntimeState>, path: string = runtimeStatePath(), fs: ConfigFs = nodeConfigFs): RuntimeState {
  const next = parseRuntimeState({ ...readRuntimeState(path, fs), ...patch });
  try { fs.writeAtomic(path, JSON.stringify(next, null, 2) + "\n"); } catch {}
  return next;
}
