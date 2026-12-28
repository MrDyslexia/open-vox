// S1/S2/S4 regressions: main is V2-only on OpenCode 2.6.7 and the server entry is typed
// against the real `@opencode/plugin` 2.6.7 Context.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import plugin, { setupOpenVoxV2, v1Messages, type SessionMessageInfo, type V2Context, type V2Event } from "../src/opencode-v2";
import * as pluginModule from "../src/plugin";
import * as repeatUi from "../src/repeat-ui";
import { OPEN_VOX_RPC } from "../src/rpc";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("S1: no V1 @opencode-ai packages remain in package.json or bun.lock", () => {
  expect(read("package.json")).not.toContain("@opencode-ai");
  expect(read("bun.lock")).not.toContain("@opencode-ai");
});

test("S1: @opencode/plugin is pinned to 2.6.7 as dev and peer dependency", () => {
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.devDependencies["@opencode/plugin"]).toBe("2.6.7");
  expect(pkg.peerDependencies["@opencode/plugin"]).toBe("2.6.7");
});

test("S2: the V1 plugin export and V1 TUI publish helper are gone", () => {
  expect("OpenVoxPlugin" in pluginModule).toBe(false);
  expect("publishAttached" in repeatUi).toBe(false);
  expect(existsSync(join(root, "src", "index.ts"))).toBe(false);
  expect(read("src/installer.ts")).not.toMatch(/src[\\/"', ]+index/);
});

test("S4: the default export is the V2 plugin definition", () => {
  expect(plugin.id).toBe("open-vox");
  expect(typeof plugin.setup).toBe("function");
});

test("S4: the RPC definition keeps the id, method and event the TUI uses", () => {
  expect(OPEN_VOX_RPC.id).toBe("open-vox");
  expect(Object.keys(OPEN_VOX_RPC.methods)).toEqual(["command"]);
  expect(Object.keys(OPEN_VOX_RPC.events)).toEqual(["command"]);
  expect(OPEN_VOX_RPC.methods.command.input).toMatchObject({ required: ["command"], properties: { command: { type: "string" } } });
  expect(OPEN_VOX_RPC.events.command.schema).toMatchObject({ type: "object", required: ["command"] });
});

test("S4: 2.6.7 SessionMessageInfo entries adapt to V1 messages", () => {
  const entries: SessionMessageInfo[] = [
    { id: "u", type: "user", time: { created: 1 }, text: "Question" },
    { id: "a", type: "assistant", time: { created: 2, completed: 3 }, agent: "build", model: { providerID: "p", id: "m" }, finish: "stop",
      content: [{ type: "text", text: "Answer" }] },
  ] as SessionMessageInfo[];
  const messages = v1Messages("s", entries);
  expect(messages.map(message => [message.info.id, message.info.role])).toEqual([["u", "user"], ["a", "assistant"]]);
  expect(messages[1].parts).toMatchObject([{ type: "text", text: "Answer" }]);
});

/** A typed fake of the Context subset the server entry uses. */
function fakeContext() {
  const state = { subscriptions: 0, signals: [] as AbortSignal[], disposed: 0 };
  const ctx = {
    location: { directory: "local" },
    session: {
      get: async () => { throw new Error("unused"); },
      context: async () => [],
    },
    event: {
      subscribe: (options?: { signal?: AbortSignal }) => {
        state.subscriptions++;
        const signal = options?.signal;
        if (signal) state.signals.push(signal);
        return (async function* (): AsyncGenerator<V2Event> {
          await new Promise(resolve => signal?.addEventListener("abort", resolve, { once: true }));
        })();
      },
    },
    rpc: {
      register: async () => ({ events: { emit: async () => {} }, dispose: async () => { state.disposed++; } }),
    },
  } as unknown as V2Context;
  return { ctx, state };
}

test("S4: setup's single cleanup releases the RPC registration, stops the event loop and disposes hooks", async () => {
  const { ctx, state } = fakeContext();
  let hooksDisposed = 0;
  const cleanup = await setupOpenVoxV2(ctx, () => ({ event: async () => {}, dispose: async () => { hooksDisposed++; } }));
  await Bun.sleep(5);
  expect(state.subscriptions).toBe(1);
  expect(state.signals[0].aborted).toBe(false);
  await cleanup();
  expect(state.signals[0].aborted).toBe(true);
  expect(state.disposed).toBe(1);
  expect(hooksDisposed).toBe(1);
  await Bun.sleep(150);
  expect(state.subscriptions).toBe(1);
});

test("S4: a failed RPC registration releases what setup started and rethrows", async () => {
  const { ctx } = fakeContext();
  const failing = { ...ctx, rpc: { register: async () => { throw new Error("rpc down"); } } } as unknown as V2Context;
  let hooksDisposed = 0;
  await expect(setupOpenVoxV2(failing, () => ({ dispose: async () => { hooksDisposed++; } }))).rejects.toThrow("rpc down");
  expect(hooksDisposed).toBe(1);
});
