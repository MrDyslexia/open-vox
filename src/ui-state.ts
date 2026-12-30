import { win32 } from "node:path";
import { appHome, nodeConfigFs, type ConfigFs } from "./config";

/** Sidebar presentation state only (which blocks are expanded). Never read by the narration pipeline. */
export type UiState = { open: boolean; statsOpen: boolean };
export const DEFAULT_UI_STATE: UiState = { open: true, statsOpen: false };

export const uiStatePath = (env: Record<string, string | undefined> = process.env) => win32.join(appHome(env), "ui-state.json");

/** Tolerant parser: each invalid field falls back to its own default; unknown keys are dropped. */
export function parseUiState(raw: unknown): UiState {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    open: typeof input.open === "boolean" ? input.open : DEFAULT_UI_STATE.open,
    statsOpen: typeof input.statsOpen === "boolean" ? input.statsOpen : DEFAULT_UI_STATE.statsOpen,
  };
}

export function readUiState(path: string = uiStatePath(), fs: ConfigFs = nodeConfigFs): UiState {
  try { return parseUiState(JSON.parse(fs.read(path))); } catch { return DEFAULT_UI_STATE; }
}

/** Merges one change into the stored state; a write failure is swallowed (the UI keeps working, it just forgets). */
export function writeUiState(patch: Partial<UiState>, path: string = uiStatePath(), fs: ConfigFs = nodeConfigFs): UiState {
  const next = parseUiState({ ...readUiState(path, fs), ...patch });
  try { fs.writeAtomic(path, JSON.stringify(next, null, 2) + "\n"); } catch {}
  return next;
}
