// T5/S6: the TUI is type-checked against @opencode/plugin 2.6.7, resolves its location with the
// `ctx.data.location.default()` fallback and only accepts RPC replies for that location.
// The pure logic lives in `tui/rpc-scope.ts`; rendering is not exercised here.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { acceptCommandEvent, resolveLocation, sidebarPalette } from "../tui/rpc-scope";

const tuiSource = () => readFileSync(new URL("../tui/open-vox.tsx", import.meta.url), "utf8");

test("location falls back to ctx.data.location.default() when ctx.location is undefined", () => {
  let calls = 0;
  const fallback = { directory: "C:/work/repo", workspaceID: "ws-default" };
  const data = { location: { default: () => { calls++; return fallback; } } };
  expect(resolveLocation({ location: undefined, data })).toBe(fallback);
  expect(calls).toBe(1);
  const own = { directory: "C:/work/own" };
  expect(resolveLocation({ location: own, data })).toBe(own);
  expect(calls).toBe(1);
});

test("RPC command events are accepted only for the TUI location", () => {
  const here = { directory: "C:/work/repo" };
  const event = (location: Record<string, unknown>, data: Record<string, unknown> = { command: "status:x" }) =>
    ({ location: location as { directory: string }, data });
  expect(acceptCommandEvent(event({ directory: "C:/work/repo" }), here)).toBe("status:x");
  // Another directory.
  expect(acceptCommandEvent(event({ directory: "C:/work/other" }), here)).toBeUndefined();
  // Another workspace, whether carried by the event location or by its data.
  expect(acceptCommandEvent(event({ directory: "C:/work/repo", workspaceID: "ws-2" }), here)).toBeUndefined();
  expect(acceptCommandEvent(event({ directory: "C:/work/repo" }, { command: "status:x", workspaceID: "ws-2" }), here)).toBeUndefined();
  const inWorkspace = { directory: "C:/work/repo", workspaceID: "ws-1" };
  expect(acceptCommandEvent(event({ directory: "C:/work/repo", workspaceID: "ws-2" }), inWorkspace)).toBeUndefined();
  expect(acceptCommandEvent(event({ directory: "C:/work/repo", workspaceID: "ws-1" }), inWorkspace)).toBe("status:x");
  expect(acceptCommandEvent(event({ directory: "C:/work/repo" }, { command: "status:x", workspaceID: "ws-1" }), inWorkspace)).toBe("status:x");
});

test("RPC event data without a string command is ignored", () => {
  const here = { directory: "C:/work/repo" };
  for (const data of [{}, { command: 1 }, { command: null }, { command: { kind: "status" } }, { other: "status:x" }])
    expect(acceptCommandEvent({ location: here, data }, here)).toBeUndefined();
  expect(acceptCommandEvent({ location: here, data: { command: "" } }, here)).toBe("");
});

test("sidebar palette reads the 2.6.7 ResolvedTheme fields", () => {
  const theme = {
    text: { base: "T", muted: "M", feedback: { success: { base: "S" }, error: { base: "E" }, warning: { base: "W" }, info: { base: "I" } } },
    background: { base: "B", raised: { base: "R", high: "H", max: "X" } },
  };
  expect(sidebarPalette(theme)).toEqual({
    text: "T", textMuted: "M", success: "S", error: "E", warning: "W", background: "B", backgroundElement: "R",
  });
});

test("TUI is type-checked and wired through the location scope", () => {
  const source = tuiSource();
  expect(source).not.toContain("@ts-nocheck");
  expect(source).toContain('from "./rpc-scope"');
  expect(source).toContain("resolveLocation(props.ctx)");
  expect(source).toContain("acceptCommandEvent(event, location())");
  expect(source).toContain("sidebarPalette(props.ctx.theme)");
  expect(source).toContain("rpc.command({ command }, { location: location() })");
  const tsconfig = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"));
  expect(tsconfig.include).toContain("tui/**/*.tsx");
  expect(tsconfig.compilerOptions.jsxImportSource).toBe("@opentui/solid");
});

test("sidebar keeps the device status separate from a clearly marked profile control", () => {
  const source = tuiSource();
  expect(source).toContain('flexDirection="column" gap={0}');
  expect(source).toContain('Runtime: ');
  expect(source).toContain('onMouseDown={toggleProfile.onMouseDown}');
  expect(source).not.toContain('paddingTop={1}');
  expect(source).not.toContain('paddingBottom={1}');
});

test("device row carries a clickable CPU/GPU control that toasts the refusal reason", () => {
  const source = tuiSource();
  expect(source).toContain("profileToggle(view())");
  expect(source).toContain("repeat.toggleProfile(session())");
  expect(source).toContain('props.ctx.ui.toast.show({ variant: "warning", message: result.refused })');
  expect(source).toContain("deviceLabel(view())");
  expect(source).toContain("onMouseDown={toggleProfile.onMouseDown}");
});
