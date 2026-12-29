import { expect, test } from "bun:test";
import plugin, { createV2Bridge, setupOpenVoxV2, type SessionInfo, type SessionMessageInfo, type V2Context, type V2Event, type V2Session } from "../src/opencode-v2";
import { OPEN_VOX_RPC } from "../src/rpc";
import { createCoordinator } from "../src/plugin";
import { selectLatestPersisted, type Selection } from "../src/final-response";
import type { Event } from "../src/host-types";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Fixtures are shaped like the 2.6.7 records the plugin Context returns (`session.context`,
// `session.get`, `event.subscribe`), typed with the types derived from it.
type Kind<K extends string> = Extract<SessionMessageInfo, { type: K }>;
type Assistant = Kind<"assistant">;
type Idle = Kind<"idle">;
type LocationRef = NonNullable<V2Event["location"]>;

const info = (id = "s"): SessionInfo => ({
  id, projectID: "p", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 }, location: { directory: "local" },
});
const user = (id: string, created: number, text = "Question"): Kind<"user"> => ({ id, type: "user", time: { created }, text });
const assistant = (id: string, created: number, finish: Assistant["finish"], content: Assistant["content"], completed = created + 1): Assistant =>
  ({ id, type: "assistant", time: { created, completed }, finish, content, agent: "build", model: { id: "m", providerID: "p" } });
const answer = (id: string, created: number, text = " Answer ") =>
  assistant(id, created, "stop", [{ type: "reasoning", text: "thinking" }, { type: "text", text }]);
const toolStep = (id: string, created: number) => assistant(id, created, "tool-calls",
  [{ type: "tool", id: "t", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "file" }] }, time: { created } }]);
const synthetic = (id: string, created: number): Kind<"synthetic"> => ({ id, type: "synthetic", time: { created }, text: "Background task finished" });
const system = (id: string, created: number): Kind<"system"> => ({ id, type: "system", time: { created }, text: "Reminder" });
const skill = (id: string, created: number): Kind<"skill"> => ({ id, type: "skill", time: { created }, skill: "k", name: "review", text: "Skill body" });
const shell = (id: string, created: number): Kind<"shell"> =>
  ({ id, type: "shell", time: { created, completed: created }, shellID: "sh", command: "ls", status: "exited", exit: 0 });
const compaction = (id: string, created: number): Kind<"compaction"> =>
  ({ id, type: "compaction", time: { created }, status: "completed", reason: "auto", summary: "Earlier work" });
const switched = (id: string, created: number): Kind<"location-switched"> =>
  ({ id, type: "location-switched", time: { created }, location: { directory: "other" } });
const agentSwitched = (id: string, created: number): Kind<"agent-switched"> => ({ id, type: "agent-switched", time: { created }, agent: "plan" });
const modelSwitched = (id: string, created: number): Kind<"model-switched"> =>
  ({ id, type: "model-switched", time: { created }, model: { id: "m2", providerID: "p" } });
const idle = (id: string, created: number, outcome: Idle["outcome"]): Idle => ({ id, type: "idle", time: { created }, outcome });
const turn = (): SessionMessageInfo[] => [user("u", 1), toolStep("a1", 2), answer("a2", 4)];

function fakeSession(entries: SessionMessageInfo[] = turn(), session: SessionInfo = info()) {
  const calls: string[] = [];
  const fake = {
    calls,
    entries,
    get: async ({ sessionID }: { sessionID: string }) => { calls.push(`get:${sessionID}`); if (sessionID !== session.id) throw new Error("missing"); return session; },
    context: async ({ sessionID }: { sessionID: string }) => { calls.push(`context:${sessionID}`); if (sessionID !== session.id) throw new Error("missing"); return fake.entries; },
  };
  // The fakes implement only the call signatures the bridge uses (no request options).
  return fake as typeof fake & V2Session;
}

const here: LocationRef = { directory: "local" };
let eventSeq = 0;
/** A 2.6.7 durable session event record; `location` defaults to the plugin's own location. */
function v2<T extends V2Event["type"]>(type: T, data: Extract<V2Event, { type: T }>["data"], location: LocationRef | null = here) {
  const seq = ++eventSeq;
  return { id: `evt${seq}`, created: seq, type, durable: { aggregateID: "s", seq, version: 1 }, data,
    ...(location ? { location } : {}) } as Extract<V2Event, { type: T }>;
}
const started = (sessionID = "s") => v2("session.execution.started", { sessionID });
const step = (assistantMessageID: string, sessionID = "s") => v2("session.step.started",
  { sessionID, assistantMessageID, agent: "build", model: { id: "m", providerID: "p" }, started: 1 });
const succeeded = (sessionID = "s") => v2("session.execution.succeeded", { sessionID });
/** A completed turn as the host reports it: the execution starts, steps run, the execution succeeds. */
const completed = (...steps: string[]) => [started(), ...steps.map(id => step(id)), succeeded()];

function narrator(entries: SessionMessageInfo[] = turn(), workspaceID?: string) {
  const session = fakeSession(entries);
  const bridge = createV2Bridge(session, "local", workspaceID);
  const output: Selection[] = [];
  const coordinator = createCoordinator(bridge.client, "local", async value => { output.push(value); });
  const run = async (...events: V2Event[]) => {
    for (const event of events) for (const translated of await bridge.translate(event)) await coordinator.event({ event: translated });
  };
  return { session, bridge, output, run };
}
const narrated = { sessionID: "s", messageID: "a2", text: "Answer" };

test("default export satisfies the V2 loader contract", () => {
  expect(plugin.id).toBe("open-vox");
  expect(typeof plugin.setup).toBe("function");
});

test("a succeeded execution narrates the final stop response through the unchanged coordinator", async () => {
  const { output, run } = narrator();
  await run(...completed("a1", "a2"));
  expect(output).toEqual([narrated]);
});

test("a started execution announces the new user turn before any response", async () => {
  const bridge = createV2Bridge(fakeSession([user("u", 1)]), "local");
  const events = await bridge.translate(started());
  expect(events.map(e => [e.type, (e.properties as any).info.role, (e.properties as any).info.id])).toEqual([["message.updated", "user", "u"]]);
});

test("only the last response after the latest user is announced", async () => {
  const bridge = createV2Bridge(fakeSession(), "local");
  for (const event of [started(), step("a1"), step("a2")]) await bridge.translate(event);
  const events = await bridge.translate(succeeded());
  expect(events.map(e => (e.properties as any).info.id)).toEqual(["u", "a2"]);
  expect((events[1].properties as any).info).toMatchObject({ role: "assistant", parentID: "u", finish: "stop", time: { created: 4, completed: 5 } });
});

test("persisted history maps to V1 messages with parent links and a bounded limit", async () => {
  const bridge = createV2Bridge(fakeSession(turn()), "local");
  const history = await bridge.client.session.messages!({ path: { id: "s" }, query: { directory: "local", limit: 2 } });
  expect(history.data!.map(m => [m.info.id, m.info.role, (m.info as any).parentID])).toEqual([["a1", "assistant", "u"], ["a2", "assistant", "u"]]);
  expect(history.data![1].parts.map(p => p.type)).toEqual(["reasoning", "text"]);
  const single = await bridge.client.session.message({ path: { id: "s", messageID: "u" }, query: { directory: "local" } });
  expect(single.data!.parts).toMatchObject([{ type: "text", text: "Question", messageID: "u", sessionID: "s" }]);
});

test("V2 call failures become V1 error results instead of throwing", async () => {
  const bridge = createV2Bridge(fakeSession(), "local");
  expect((await bridge.client.session.get({ path: { id: "other" }, query: { directory: "local" } })).error).toBeDefined();
  expect((await bridge.client.session.message({ path: { id: "s", messageID: "nope" }, query: { directory: "local" } })).error).toBeDefined();
});

const error = { type: "ProviderError", message: "boom" };
test.each([
  ["session.deleted", v2("session.deleted", { sessionID: "s" }), { type: "session.deleted", properties: { info: { id: "s" } } }],
  ["session.execution.failed", v2("session.execution.failed", { sessionID: "s", error }), { type: "session.error", properties: { sessionID: "s" } }],
  ["session.execution.interrupted", v2("session.execution.interrupted", { sessionID: "s", reason: "user" }), { type: "session.error", properties: { sessionID: "s" } }],
  ["session.step.failed", v2("session.step.failed", { sessionID: "s", assistantMessageID: "a2", error }), { type: "session.error", properties: { sessionID: "s" } }],
  ["session.revert.staged", v2("session.revert.staged", { sessionID: "s", revert: { messageID: "u" } }), { type: "message.removed", properties: { sessionID: "s" } }],
  ["session.revert.committed", v2("session.revert.committed", { sessionID: "s", to: "u" }), { type: "message.removed", properties: { sessionID: "s" } }],
  ["session.compaction.ended", v2("session.compaction.ended", { sessionID: "s", reason: "auto", text: "summary" }), { type: "session.compacted", properties: { sessionID: "s" } }],
  ["session.compaction.failed", v2("session.compaction.failed", { sessionID: "s", reason: "auto", error }), { type: "session.compacted", properties: { sessionID: "s" } }],
  ["session.step.started", step("a2"), { type: "message.part.updated", properties: { part: { sessionID: "s" } } }],
] as [string, V2Event, Event][])("%s maps to its V1 invalidation event", async (_type, event, expected) => {
  const bridge = createV2Bridge(fakeSession(), "local");
  expect(await bridge.translate(event)).toEqual([expected]);
});

test("compaction blocks selection until it ends", async () => {
  const bridge = createV2Bridge(fakeSession(), "local");
  const [updated] = await bridge.translate(v2("session.compaction.started", { sessionID: "s", reason: "auto" }));
  expect(updated).toMatchObject({ type: "session.updated", properties: { info: { id: "s" } } });
  expect((updated.properties as any).info.time.compacting).toBeNumber();
  expect((await bridge.client.session.get({ path: { id: "s" }, query: { directory: "local" } })).data!.time.compacting).toBeNumber();
  await bridge.translate(v2("session.compaction.ended", { sessionID: "s", reason: "auto", text: "summary" }));
  expect((await bridge.client.session.get({ path: { id: "s" }, query: { directory: "local" } })).data!.time.compacting).toBeUndefined();
});

test("events from another directory and unknown events are ignored", async () => {
  const session = fakeSession();
  const bridge = createV2Bridge(session, "local");
  expect(await bridge.translate(v2("session.execution.succeeded", { sessionID: "s" }, { directory: "elsewhere" }))).toEqual([]);
  expect(await bridge.translate({ ...succeeded(), type: "session.renamed" } as unknown as V2Event)).toEqual([]);
  expect(await bridge.translate({ type: "server.connected" } as unknown as V2Event)).toEqual([]);
  expect(session.calls).toEqual([]);
});

// --- T4/T7 (S5): a located event must match directory AND workspaceID (as in status-provider);
// an unlocated session event is ours only when its session is proven ours (cached per session).

// Observed live on OpenCode 2.6.7 (`opencode run --standalone`, plugin location without a workspace):
// execution events carry no `location` key at all; only the step event is located, by directory only.
//   session.execution.started   keys=id,created,type,durable,data          data={sessionID}
//   session.step.started        keys=id,created,type,durable,location,data location={directory}
//                               data={sessionID,assistantMessageID,agent,model,credentialID,snapshot,started}
//   session.execution.succeeded keys=id,created,type,durable,data          data={sessionID}
const liveTurn = (...steps: string[]) => [
  started("s"), ...steps.map(id => ({ ...step(id, "s"), location: { directory: "local" } })), succeeded("s"),
].map(event => event.type === "session.step.started" ? event : (({ location: _drop, ...rest }) => rest)(event) as V2Event);

test("the live 2.6.7 turn shape (unlocated execution events) narrates once for a session of the plugin directory", async () => {
  const { output, run } = narrator();
  const events = liveTurn("a1", "a2");
  expect(events.map(event => "location" in event)).toEqual([false, true, true, false]);
  await run(...events, events[3], events[3]);
  expect(output).toEqual([narrated]);
});

test("the ownership verdict of a session is read once and cached", async () => {
  const session = fakeSession();
  const bridge = createV2Bridge(session, "local");
  for (const event of [...liveTurn("a1", "a2"), ...liveTurn("a2")]) await bridge.translate(event);
  expect(session.calls.filter(call => call.startsWith("get"))).toEqual(["get:s"]);
});

test("session.deleted clears the cached verdict", async () => {
  const session = fakeSession();
  const bridge = createV2Bridge(session, "local");
  const unlocated = (event: V2Event) => (({ location: _drop, ...rest }) => rest)(event) as V2Event;
  expect(await bridge.translate(unlocated(v2("session.deleted", { sessionID: "s" })))).toEqual([{ type: "session.deleted", properties: { info: { id: "s" } } }]);
  await bridge.translate(unlocated(started()));
  expect(session.calls.filter(call => call.startsWith("get"))).toEqual(["get:s", "get:s"]);
});

test("an unlocated event without a session id is ignored without any lookup", async () => {
  const session = fakeSession();
  const bridge = createV2Bridge(session, "local");
  expect(await bridge.translate({ ...started(), location: undefined, data: {} } as unknown as V2Event)).toEqual([]);
  expect(session.calls).toEqual([]);
});

test("an unlocated event of a session in another directory is ignored without reading its context", async () => {
  const session = fakeSession(turn(), { ...info(), location: { directory: "elsewhere" } });
  const bridge = createV2Bridge(session, "local");
  const output: Selection[] = [];
  const coordinator = createCoordinator(bridge.client, "local", async value => { output.push(value); });
  for (const event of completed("a1", "a2").map(event => ({ ...event, location: undefined })))
    for (const translated of await bridge.translate(event)) await coordinator.event({ event: translated });
  expect(output).toEqual([]);
  expect(session.calls.filter(call => call.startsWith("context"))).toEqual([]);
});

test("an unlocated event whose session cannot be read is ignored", async () => {
  const { session, output, run } = narrator();
  await run(...completed("a1", "a2").map(event => ({ ...event, location: undefined, data: { ...event.data, sessionID: "gone" } }) as V2Event));
  expect(output).toEqual([]);
  expect(session.calls.filter(call => call.startsWith("context"))).toEqual([]);
});

test("a session.get failure for our own session fails closed", async () => {
  const session = fakeSession();
  const bridge = createV2Bridge({ ...session, get: async () => { throw new Error("unavailable"); } } as unknown as V2Session, "local");
  const output: Selection[] = [];
  const coordinator = createCoordinator(bridge.client, "local", async value => { output.push(value); });
  for (const event of completed("a1", "a2").map(event => ({ ...event, location: undefined })))
    for (const translated of await bridge.translate(event)) await coordinator.event({ event: translated });
  expect(output).toEqual([]);
  expect(session.calls.filter(call => call.startsWith("context"))).toEqual([]);
});

test("a plugin scoped to a workspace accepts unlocated events only for a session a located event proved ours", async () => {
  const unproven = narrator(turn(), "w1");
  await unproven.run(...completed("a1", "a2").map(event => ({ ...event, location: undefined })));
  expect(unproven.output).toEqual([]);
  const proven = narrator(turn(), "w1");
  await proven.run(...liveTurn("a1", "a2").map(event => "location" in event ? { ...event, location: { directory: "local", workspaceID: "w1" } } : event));
  expect(proven.output).toEqual([narrated]);
});

test("a session a located event proved foreign stays foreign for its unlocated events", async () => {
  const { output, run } = narrator();
  await run(...liveTurn("a1", "a2").map(event => "location" in event ? { ...event, location: { directory: "elsewhere" } } : event));
  expect(output).toEqual([]);
});

test("an event from another workspace of the same directory is ignored", async () => {
  const { session, output, run } = narrator(turn(), "w1");
  await run(...completed("a1", "a2").map(event => ({ ...event, location: { directory: "local", workspaceID: "w2" } })));
  expect(output).toEqual([]);
  expect(session.calls).toEqual([]);
});

test("a workspace event is ignored by a plugin without a workspace, and the plugin's own workspace narrates", async () => {
  const outside = narrator();
  await outside.run(...completed("a1", "a2").map(event => ({ ...event, location: { directory: "local", workspaceID: "w1" } })));
  expect(outside.output).toEqual([]);
  const inside = narrator(turn(), "w1");
  await inside.run(...completed("a1", "a2").map(event => ({ ...event, location: { directory: "local", workspaceID: "w1" } })));
  expect(inside.output).toEqual([narrated]);
});

// --- T4 (S3, S5): every SessionMessageInfo kind is handled conservatively.

test("a synthetic message after the assistant reply blocks stale narration of that reply", async () => {
  const { bridge, output, run } = narrator([...turn(), synthetic("x", 6)]);
  await run(...completed("a2"));
  expect(output).toEqual([]);
  const history = await bridge.client.session.messages!({ path: { id: "s" }, query: { directory: "local", limit: 100 } });
  expect(selectLatestPersisted({ id: "s", time: { created: 1, updated: 2 } }, history.data!)).toBeUndefined();
});

test.each([
  ["synthetic", synthetic("x", 3)],
  ["system", system("x", 3)],
  ["shell", shell("x", 3)],
  ["compaction", compaction("x", 3)],
  ["location-switched", switched("x", 3)],
  ["idle (interrupted)", idle("x", 3, "interrupted")],
  ["unknown kind", { ...synthetic("x", 3), type: "future-kind" } as unknown as SessionMessageInfo],
])("a %s entry before the final reply means the reply is not user-directed", async (_kind, entry) => {
  const { output, run } = narrator([user("u", 1), toolStep("a1", 2), entry, answer("a2", 4)]);
  await run(...completed("a1", "a2"));
  expect(output).toEqual([]);
});

test.each([
  ["synthetic", synthetic("x", 6)],
  ["system", system("x", 6)],
  ["skill", skill("x", 6)],
  ["shell", shell("x", 6)],
  ["compaction", compaction("x", 6)],
  ["location-switched", switched("x", 6)],
  ["idle (failed)", idle("x", 6, "failed")],
  ["idle (interrupted)", idle("x", 6, "interrupted")],
  ["unknown kind", { ...synthetic("x", 6), type: "future-kind" } as unknown as SessionMessageInfo],
  ["malformed entry", null as unknown as SessionMessageInfo],
])("a %s entry after the reply blocks its narration", async (_kind, entry) => {
  const { output, run } = narrator([...turn(), entry]);
  await run(...completed("a1", "a2"));
  expect(output).toEqual([]);
});

test.each([
  ["idle (succeeded) after the reply", [...turn(), idle("i", 6, "succeeded")]],
  ["a skill attached to the prompt", [user("u", 1), skill("k", 1), toolStep("a1", 2), answer("a2", 4)]],
  ["agent and model switches", [agentSwitched("g", 0), modelSwitched("m", 0), ...turn(), modelSwitched("m2", 6)]],
] as [string, SessionMessageInfo[]][])("%s does not block narration", async (_kind, entries) => {
  const { output, run } = narrator(entries);
  await run(...completed("a1", "a2"));
  expect(output).toEqual([narrated]);
});

test("a compaction message is never narrated, even when the user turn is outside the context window", async () => {
  const { bridge, output, run } = narrator([compaction("c", 3), answer("a2", 4)]);
  await run(...completed("a2"));
  expect(output).toEqual([]);
  const history = await bridge.client.session.messages!({ path: { id: "s" }, query: { directory: "local", limit: 100 } });
  expect(selectLatestPersisted({ id: "s", time: { created: 1, updated: 2 } }, history.data!)).toBeUndefined();
});

// --- T4 (S3, S5): finalization is `session.execution.succeeded`, once per turn.

test("an interrupted or failed turn is not narrated", async () => {
  const interrupted = narrator();
  await interrupted.run(started(), step("a1"), step("a2"), v2("session.execution.interrupted", { sessionID: "s", reason: "user" }));
  expect(interrupted.output).toEqual([]);
  // A replayed success after the interruption still does not narrate the interrupted reply.
  await interrupted.run(succeeded());
  expect(interrupted.output).toEqual([]);
  const failed = narrator([user("u", 1), toolStep("a1", 2), { ...answer("a2", 4), error }]);
  await failed.run(started(), step("a1"), step("a2"), v2("session.execution.failed", { sessionID: "s", error }), succeeded());
  expect(failed.output).toEqual([]);
});

test("an interrupted turn recorded only by its idle marker is not narrated", async () => {
  const { output, run } = narrator([...turn(), idle("i", 6, "interrupted")]);
  await run(...completed("a1", "a2"));
  expect(output).toEqual([]);
});

test("a duplicate succeeded event narrates once", async () => {
  const { output, run } = narrator();
  await run(...completed("a1", "a2"), succeeded(), succeeded());
  expect(output).toEqual([narrated]);
});

test("a later turn is narrated after an earlier one", async () => {
  const entries = turn();
  const { session, output, run } = narrator(entries);
  await run(...completed("a1", "a2"));
  session.entries = [...entries, idle("i", 6, "succeeded"), user("u2", 7, "Next"), answer("a3", 8, "Second")];
  await run(...completed("a3"));
  expect(output).toEqual([narrated, { sessionID: "s", messageID: "a3", text: "Second" }]);
});

// --- T4 (S3, S5): `session.context` is the model context window, not the full history.

test("a final assistant missing from the context window is not replaced by an older reply", async () => {
  const { output, run } = narrator([user("u0", 1), answer("a0", 2)]);
  await run(started(), step("a9"), succeeded());
  expect(output).toEqual([]);
});

test("a triggering user message missing from the context window narrates nothing", async () => {
  const { output, run } = narrator([answer("a2", 4)]);
  await run(...completed("a2"));
  expect(output).toEqual([]);
});

test("a success without an observed step for its final reply narrates nothing", async () => {
  const { output, run } = narrator();
  await run(succeeded());
  expect(output).toEqual([]);
  await run(started(), succeeded());
  expect(output).toEqual([]);
});

// --- Server entry: subscription filter, reconnect and cleanup.

const handledTypes = [
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.started", "session.step.failed", "session.deleted", "session.revert.staged", "session.revert.committed",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
];

/** Each subscription replays its batch of events and then ends (throws) or waits for abort. */
function fakeContext(batches: { events: V2Event[]; disconnect?: boolean }[] = [{ events: [] }], entries: SessionMessageInfo[] = turn(),
  location: { directory: string; workspaceID?: string } = { directory: "local" }) {
  const emitted: unknown[] = [];
  const state = { registered: undefined as any, handlers: undefined as any, disposed: false, options: [] as unknown[] };
  const ctx = {
    location,
    session: fakeSession(entries),
    event: { subscribe: (options: { signal?: AbortSignal; types?: readonly string[] } = {}) => {
      state.options.push({ types: options.types });
      const batch = batches[state.options.length - 1] ?? { events: [] };
      return (async function* () {
        for (const event of batch.events) yield event;
        if (batch.disconnect) throw new Error("stream closed");
        await new Promise(resolve => options.signal?.addEventListener("abort", resolve, { once: true }));
      })();
    } },
    rpc: { register: async (definition: any, handlers: any) => {
      state.registered = definition; state.handlers = handlers;
      return { events: { emit: async (name: string, data: unknown) => { emitted.push([name, data]); } }, dispose: async () => { state.disposed = true; } };
    } },
  } as unknown as V2Context;
  return { ctx, emitted, state };
}

test("setup subscribes only to the event types the adapter handles", async () => {
  const { ctx, state } = fakeContext();
  const cleanup = await setupOpenVoxV2(ctx, () => ({}));
  await Bun.sleep(5);
  expect(state.options).toEqual([{ types: handledTypes }]);
  await cleanup();
});

test("a resubscribe after a disconnect that replays the success narrates once", async () => {
  const { ctx, state } = fakeContext([{ events: completed("a1", "a2"), disconnect: true }, { events: [succeeded(), ...completed("a1", "a2")] }]);
  const output: Selection[] = [];
  const cleanup = await setupOpenVoxV2(ctx, (client, directory) => {
    const coordinator = createCoordinator(client, directory, async value => { output.push(value); });
    return { event: coordinator.event, dispose: async () => coordinator.dispose() };
  });
  await Bun.sleep(200);
  expect(state.options.length).toBe(2);
  expect(output).toEqual([narrated]);
  await cleanup();
});

test("setup bridges RPC commands both ways and cleans up", async () => {
  const { ctx, emitted, state } = fakeContext([{ events: [v2("session.deleted", { sessionID: "s" })] }]);
  const seen: unknown[] = [];
  let publish!: (command: string) => Promise<void>;
  let disposed = false;
  const cleanup = await setupOpenVoxV2(ctx, (_client, directory, send) => {
    expect(directory).toBe("local");
    publish = send;
    return { event: async ({ event }) => { seen.push(event); }, dispose: async () => { disposed = true; } };
  });
  expect(state.registered).toBe(OPEN_VOX_RPC);
  expect(await state.handlers.command({ command: "ping" }, {})).toEqual({});
  await publish("pong");
  await Bun.sleep(10);
  expect(seen).toContainEqual({ type: "tui.command.execute", properties: { command: "ping" } });
  expect(seen).toContainEqual({ type: "session.deleted", properties: { info: { id: "s" } } });
  expect(emitted).toEqual([["command", { command: "pong" }]]);
  await cleanup();
  expect(state.disposed).toBe(true);
  expect(disposed).toBe(true);
});

test("setup narrates the live 2.6.7 turn shape once", async () => {
  const { ctx } = fakeContext([{ events: liveTurn("a1", "a2") }]);
  const output: Selection[] = [];
  const cleanup = await setupOpenVoxV2(ctx, (client, directory) => {
    const coordinator = createCoordinator(client, directory, async value => { output.push(value); });
    return { event: coordinator.event, dispose: async () => coordinator.dispose() };
  });
  await Bun.sleep(100);
  expect(output).toEqual([narrated]);
  await cleanup();
});

test("setup with the live ctx.location shape (project, no workspaceID key) narrates the live turn once", async () => {
  const location = { directory: "local", project: { id: "p", directory: "local", canonical: "local" } };
  const { ctx } = fakeContext([{ events: [...liveTurn("a1", "a2"), liveTurn("a2")[2]] }], turn(), location);
  const output: Selection[] = [];
  const cleanup = await setupOpenVoxV2(ctx, (client, directory) => {
    const coordinator = createCoordinator(client, directory, async value => { output.push(value); });
    return { event: coordinator.event, dispose: async () => coordinator.dispose() };
  });
  await Bun.sleep(100);
  expect(output).toEqual([narrated]);
  await cleanup();
});

test("OPEN_VOX_LOG records event handling and ownership without message content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "open-vox-v2-log-"));
  const file = join(dir, "log.txt");
  const previous = process.env.OPEN_VOX_LOG;
  process.env.OPEN_VOX_LOG = file;
  try {
    const foreign = { ...v2("session.deleted", { sessionID: "f" }), location: { directory: "elsewhere" } };
    const { ctx } = fakeContext([{ events: [...liveTurn("a1", "a2"), foreign] }]);
    const cleanup = await setupOpenVoxV2(ctx, () => ({}));
    await Bun.sleep(50);
    await cleanup();
    const log = readFileSync(file, "utf8");
    expect(log).toContain("v2 ownership session=s ours via session.get");
    expect(log).toContain("v2 event session.execution.started session=s -> message.updated");
    expect(log).toContain("v2 event session.execution.succeeded session=s -> message.updated,message.updated");
    expect(log).toContain("v2 ownership session=f foreign via location");
    expect(log).toContain("v2 event session.deleted session=f ignored: foreign session");
    expect(log).not.toContain("Answer");
    expect(log).not.toContain("Question");
    expect(log).not.toContain("TMP");
  } finally {
    if (previous === undefined) delete process.env.OPEN_VOX_LOG; else process.env.OPEN_VOX_LOG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup scopes events to the plugin's workspace", async () => {
  const foreign = { ...v2("session.deleted", { sessionID: "f" }), location: { directory: "local", workspaceID: "w2" } };
  const own = { ...v2("session.deleted", { sessionID: "s" }), location: { directory: "local", workspaceID: "w1" } };
  const { ctx } = fakeContext([{ events: [foreign, own] }], turn(), { directory: "local", workspaceID: "w1" });
  const seen: unknown[] = [];
  const cleanup = await setupOpenVoxV2(ctx, () => ({ event: async ({ event }) => { seen.push(event); } }));
  await Bun.sleep(10);
  expect(seen).toEqual([{ type: "session.deleted", properties: { info: { id: "s" } } }]);
  await cleanup();
});
