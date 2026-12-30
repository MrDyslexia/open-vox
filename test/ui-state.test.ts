import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_UI_STATE, parseUiState, readUiState, writeUiState } from "../src/ui-state";
import type { ConfigFs } from "../src/config";

const memory = (initial?: string, failWrite = false) => {
  const files = new Map<string, string>(initial === undefined ? [] : [["ui.json", initial]]);
  const fs: ConfigFs = {
    read: p => { if (!files.has(p)) throw Error("ENOENT"); return files.get(p)!; },
    writeAtomic: (p, d) => { if (failWrite) throw Error("EACCES"); files.set(p, d); },
  };
  return { files, fs };
};

describe("sidebar ui state", () => {
  test("defaults: block open, Stats closed; a missing or corrupt file is never an error", () => {
    expect(DEFAULT_UI_STATE).toEqual({ open: true, statsOpen: false });
    expect(readUiState("ui.json", memory().fs)).toEqual(DEFAULT_UI_STATE);
    expect(readUiState("ui.json", memory("{not json").fs)).toEqual(DEFAULT_UI_STATE);
    expect(parseUiState([1, 2])).toEqual(DEFAULT_UI_STATE);
  });

  test("each invalid field falls back on its own and unknown keys are dropped", () => {
    expect(parseUiState({ open: false, statsOpen: "yes", extra: 1 })).toEqual({ open: false, statsOpen: false });
    expect(parseUiState({ open: 0, statsOpen: true })).toEqual({ open: true, statsOpen: true });
  });

  test("a change is remembered and merged without losing the other field", () => {
    const m = memory();
    expect(writeUiState({ open: false }, "ui.json", m.fs)).toEqual({ open: false, statsOpen: false });
    expect(writeUiState({ statsOpen: true }, "ui.json", m.fs)).toEqual({ open: false, statsOpen: true });
    expect(readUiState("ui.json", m.fs)).toEqual({ open: false, statsOpen: true });
    expect(JSON.parse(m.files.get("ui.json")!)).toEqual({ open: false, statsOpen: true });
  });

  test("a failing write never throws: the sidebar keeps working and just forgets", () => {
    const m = memory(undefined, true);
    expect(writeUiState({ open: false }, "ui.json", m.fs)).toEqual({ open: false, statsOpen: false });
    expect(readUiState("ui.json", m.fs)).toEqual(DEFAULT_UI_STATE);
  });

  test("the sidebar reads the state on mount and saves each toggle", () => {
    const source = readFileSync(new URL("../tui/open-vox.tsx", import.meta.url), "utf8");
    expect(source).toContain('from "../src/ui-state"');
    expect(source).toContain("createSignal(saved.open)");
    expect(source).toContain("writeUiState({ open: value })");
    expect(source).toContain("writeUiState({ statsOpen: value })");
  });
});
