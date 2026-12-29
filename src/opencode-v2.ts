// OpenCode V2 entrypoint (`Plugin.define`, typed against `@opencode/plugin` 2.6.7). Server
// plugins get no raw SDK client, so this adapter translates V2 session events and
// `session.get`/`session.context` into the V1 shapes the tested coordinator already
// consumes. Freshness and fail-closed selection stay in `plugin.ts`/`final-response.ts`.
import { Plugin } from "@opencode/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { Event, Hooks, Session } from "./host-types";
import type { MessageData } from "./final-response";
import { createPluginHooks, debugLog, type Client } from "./plugin";
import { envValue } from "./brand";
import { OPEN_VOX_RPC } from "./rpc";

/** The subset of the real 2.6.7 plugin Context this entry uses. */
export type V2Context = Pick<Plugin.Context, "location" | "session" | "event" | "rpc">;
export type V2Session = Pick<V2Context["session"], "get" | "context">;
export type SessionInfo = Awaited<ReturnType<V2Session["get"]>>;
export type SessionMessageInfo = Awaited<ReturnType<V2Session["context"]>>[number];
/** Any event the plugin event domain can yield (never `server.connected`). */
export type V2AnyEvent = V2Context["event"]["subscribe"] extends (...args: never[]) => AsyncIterable<infer E> ? E : never;

/**
 * The only event types the adapter translates; the subscription asks the host for exactly these.
 * Finalization is `session.execution.succeeded` (durable, outcome-specific); the ephemeral,
 * deprecated `session.idle` also fires after failed and interrupted executions and is not used.
 */
export const V2_EVENT_TYPES = [
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.started", "session.step.failed", "session.deleted", "session.revert.staged", "session.revert.committed",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
] as const satisfies readonly V2AnyEvent["type"][];
export type V2Event = Extract<V2AnyEvent, { type: (typeof V2_EVENT_TYPES)[number] }>;
const handled = new Set<string>(V2_EVENT_TYPES);
type Log = (message: string) => void;
type V2Registration = RpcRegistration<typeof OPEN_VOX_RPC>;
type HooksFactory = (client: Client, directory: string, publish: (command: string) => Promise<void>) => Hooks;

/** Mirrors the V1 `messages` page size; `selectLatestPersisted` rejects larger histories. */
const HISTORY_LIMIT = 100;

const ok = <T>(data: T) => ({ data });
const failed = (error: unknown) => ({ error });

/** Settings changes never start a turn (a succeeded idle marker and a prompt's skill are also neutral). */
const NEUTRAL_KINDS = new Set(["agent-switched", "model-switched"]);

/**
 * V2 messages carry no `parentID`: a response belongs to the nearest preceding user message.
 * Every other kind is handled conservatively. An injected or unknown kind (synthetic, system,
 * shell, compaction, location switch, a skill after a reply, a failed/interrupted idle marker,
 * or anything unrecognized) becomes a boundary: a user-role message whose synthetic (or
 * compaction) part makes `final-response.ts` reject it as a parent and as the latest turn, so
 * no reply before or after it is narrated as the answer to a real user prompt.
 */
export function v1Messages(sessionID: string, entries: readonly SessionMessageInfo[]): MessageData[] {
  // Runtime guard against a malformed host reply; `as unknown` keeps entries typed.
  if (!Array.isArray(entries as unknown)) return [];
  const messages: MessageData[] = [];
  let parent = "";
  let replied = false;
  for (const entry of entries) {
    // Read loosely: a newer host may send kinds (or malformed entries) the 2.6.7 types do not list.
    const loose = entry as { id?: unknown; type?: unknown; time?: { created?: unknown } } | null;
    const kind = loose?.type;
    if (entry?.type === "user") {
      parent = entry.id;
      replied = false;
      const text = typeof entry.text === "string" && entry.text ? [{ id: `${entry.id}:text`, sessionID, messageID: entry.id, type: "text", text: entry.text }] : [];
      messages.push({ info: { id: entry.id, sessionID, role: "user", time: { created: entry.time?.created } }, parts: text } as unknown as MessageData);
    } else if (typeof kind === "string" && (NEUTRAL_KINDS.has(kind) || (entry.type === "idle" && entry.outcome === "succeeded") ||
        // A skill attached to the prompt is context for it; after a reply it is injected input.
        (kind === "skill" && !replied))) {
      continue;
    } else if (entry?.type !== "assistant") {
      const id = loose?.id as string;
      parent = id;
      replied = false;
      const part = { id: `${id}:boundary`, sessionID, messageID: id, ...(kind === "compaction" ? { type: "compaction" } : { type: "text", text: "", synthetic: true }) };
      messages.push({ info: { id, sessionID, role: "user", time: { created: loose?.time?.created } }, parts: [part] } as unknown as MessageData);
    } else {
      replied = true;
      const content = Array.isArray(entry.content as unknown) ? entry.content : [];
      const parts = content.map((part, index) => ({
        id: `${entry.id}:${index}`, sessionID, messageID: entry.id, type: part?.type,
        ...(part?.type === "text" ? { text: part.text } : {}),
      }));
      messages.push({ info: {
        id: entry.id, sessionID, role: "assistant", parentID: parent, finish: entry.finish, error: entry.error,
        time: { created: entry.time?.created, completed: entry.time?.completed },
      }, parts } as unknown as MessageData);
    }
  }
  return messages;
}

function v1Session(info: SessionInfo, compacting: number | undefined): Session {
  const time = { created: info?.time?.created, updated: info?.time?.updated, ...(compacting === undefined ? {} : { compacting }) };
  return { id: info?.id, parentID: info?.parentID, revert: info?.revert, time } as Session;
}

/** A boundary from `v1Messages`: never a user prompt, so never a turn to announce or answer. */
const injected = (message: MessageData) => message.parts.some(part => part.synthetic === true || part.type === "compaction");

/**
 * One adapter per plugin instance: it owns the compaction, step and ownership state V2 reports
 * only as events. In 2.6.7 an event's `location` is optional and the execution events arrive
 * without it, so ownership is per session:
 * - a located event is ours when its directory and workspace equal the plugin's (as in
 *   status-provider; an undefined workspace matches only an undefined one), and that verdict
 *   becomes its session's verdict;
 * - an unlocated event uses its session's cached verdict, read once from `session.get`
 *   (whose public location carries no workspace, so a plugin scoped to a workspace cannot prove
 *   ownership that way); a lookup failure is not ours and is retried on the next event;
 * - an unlocated event without a session id is ignored. `session.deleted` clears the verdict.
 */
export function createV2Bridge(session: V2Session, directory: string, workspaceID?: string, log: Log = () => {}) {
  const compacting = new Map<string, number>();
  /** Ownership verdict per session (true = ours). Failed lookups are not cached. */
  const owners = new Map<string, boolean>();
  /** The assistant message of the latest step of the current execution, per session. */
  const lastStep = new Map<string, string>();
  const history = async (sessionID: string) => v1Messages(sessionID, await session.context({ sessionID }));
  const client: Client = { session: {
    get: async ({ path }) => {
      try { return ok(v1Session(await session.get({ sessionID: path.id }), compacting.get(path.id))) as never; }
      catch (error) { return failed(error) as never; }
    },
    message: async ({ path }) => {
      try {
        const found = (await history(path.id)).find(message => message.info.id === path.messageID);
        return (found ? ok(found) : failed(new Error("message not found"))) as never;
      } catch (error) { return failed(error) as never; }
    },
    messages: async ({ path, query }) => {
      try { return ok((await history(path.id)).slice(-Math.min(query.limit, HISTORY_LIMIT))) as never; }
      catch (error) { return failed(error) as never; }
    },
  } };

  const updated = (message: MessageData): Event => ({ type: "message.updated", properties: { info: message.info } } as Event);
  /**
   * The latest user turn and, when requested, only its last response: earlier steps are not final.
   * `session.context` is the model context window, not the full history, so the response must be
   * the latest step this execution reported; an older reply never stands in for a missing one.
   */
  const turn = async (sessionID: string, final?: string): Promise<Event[]> => {
    let messages: MessageData[];
    try { messages = await history(sessionID); }
    catch (error) { log(`v2 context failed session=${sessionID}: ${reason(error)}`); return []; }
    const roles = messages.map(message => message.info.role);
    const start = roles.lastIndexOf("user");
    if (start < 0 || injected(messages[start])) return [];
    const events = [updated(messages[start])];
    const last = roles.lastIndexOf("assistant");
    const response = last > start ? messages[last] : undefined;
    if (final !== undefined && response?.info.id === final) events.push(updated(response));
    return events;
  };

  type Located = { directory?: unknown; workspaceID?: unknown } | undefined;
  const here = (location: { directory?: unknown; workspaceID?: unknown }) =>
    location.directory === directory && location.workspaceID === workspaceID;

  /** Whether the session of an event is ours; `undefined` when that cannot be decided now. */
  const owned = async (sessionID: string, location: Located): Promise<boolean | undefined> => {
    if (location) {
      const verdict = here(location);
      if (owners.get(sessionID) !== verdict) log(`v2 ownership session=${sessionID} ${verdict ? "ours" : "foreign"} via location`);
      owners.set(sessionID, verdict);
      return verdict;
    }
    const cached = owners.get(sessionID);
    if (cached !== undefined) return cached;
    let found: Located;
    try { found = (await session.get({ sessionID }))?.location as Located; }
    catch (error) { log(`v2 ownership session=${sessionID} unknown: session.get failed: ${reason(error)}`); return undefined; }
    const verdict = !!found && here(found);
    log(`v2 ownership session=${sessionID} ${verdict ? "ours" : "foreign"} via session.get`);
    owners.set(sessionID, verdict);
    return verdict;
  };

  const translate = async (input: V2AnyEvent): Promise<Event[]> => {
    if (!input || !handled.has(input.type)) {
      log(`v2 event ${String(input?.type)} ignored: unhandled type`);
      return [];
    }
    const event = input as V2Event;
    const sessionID = event.data?.sessionID;
    if (typeof sessionID !== "string" || !sessionID) {
      log(`v2 event ${event.type} ignored: no session id`);
      return [];
    }
    const verdict = await owned(sessionID, (event as { location?: Located }).location);
    if (verdict !== true) {
      log(`v2 event ${event.type} session=${sessionID} ignored: ${verdict === false ? "foreign session" : "ownership unknown"}`);
      return [];
    }
    const out = await adapt(event, sessionID);
    log(`v2 event ${event.type} session=${sessionID} -> ${out.map(e => e.type).join(",") || "none"}`);
    return out;
  };

  const adapt = async (event: V2Event, sessionID: string): Promise<Event[]> => {
    const v1 = (type: string, properties: unknown) => [{ type, properties } as Event];
    switch (event.type) {
      case "session.execution.started": lastStep.delete(sessionID); return turn(sessionID);
      // Without an observed step the final reply is unknown: announce the turn, narrate nothing.
      case "session.execution.succeeded": return turn(sessionID, lastStep.get(sessionID) ?? "");
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.step.failed": return v1("session.error", { sessionID });
      case "session.deleted": compacting.delete(sessionID); lastStep.delete(sessionID); owners.delete(sessionID); return v1("session.deleted", { info: { id: sessionID } });
      case "session.revert.staged":
      case "session.revert.committed": return v1("message.removed", { sessionID });
      case "session.compaction.started": {
        const since = Date.now();
        compacting.set(sessionID, since);
        return v1("session.updated", { info: { id: sessionID, time: { compacting: since } } });
      }
      case "session.compaction.ended":
      case "session.compaction.failed": compacting.delete(sessionID); return v1("session.compacted", { sessionID });
      case "session.step.started": {
        const id = event.data.assistantMessageID;
        if (typeof id === "string" && id) lastStep.set(sessionID, id); else lastStep.delete(sessionID);
        return v1("message.part.updated", { part: { sessionID } });
      }
      default: return [];
    }
  };
  return { client, translate };
}

/** An error's message only (never session content): ids and host error text for diagnosis. */
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

// The V2 event stream ends or throws when the server restarts; reconnect with a bounded
// doubling delay that resets once real events flow again.
const RETRY_MIN_MS = 50;
const RETRY_MAX_MS = 5000;
const delay = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

export async function setupOpenVoxV2(ctx: V2Context, factory: HooksFactory = createPluginHooks): Promise<() => Promise<void>> {
  const directory = ctx.location.directory;
  const log = debugLog(envValue(process.env, "LOG"));
  log(`v2 setup directory=${directory} workspace=${ctx.location.workspaceID ?? "none"}`);
  const bridge = createV2Bridge(ctx.session, directory, ctx.location.workspaceID, log);
  let registration: V2Registration | undefined;
  const hooks = factory(bridge.client, directory, async (command) => {
    if (!registration) throw new Error("Repeat status transport failed");
    await registration.events.emit("command", { command });
  });
  // Like the V1 host, events are not awaited: a slow fetch must not delay later cancellations.
  const forward = (event: Event) => { void Promise.resolve(hooks.event?.({ event })).catch(() => {}); };
  const abort = new AbortController();
  let listening: Promise<void> = Promise.resolve();
  const cleanup = async () => {
    abort.abort();
    try { await registration?.dispose(); } catch {}
    await listening;
    await hooks.dispose?.();
  };
  try {
    registration = await ctx.rpc.register(OPEN_VOX_RPC, {
      // The host validates the input against `commandSchema` before calling the handler.
      command: async (input) => {
        const { command } = input as { command: string };
        forward({ type: "tui.command.execute", properties: { command } } as Event);
        return {};
      },
    });
    listening = (async () => {
      let retryMs = RETRY_MIN_MS;
      while (!abort.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: abort.signal, types: V2_EVENT_TYPES })) {
            if (abort.signal.aborted) break;
            // The plugin event domain never yields `server.connected` (excluded from its type),
            // so every event is real traffic and resets the backoff.
            retryMs = RETRY_MIN_MS;
            try { for (const translated of await bridge.translate(event)) forward(translated); }
            catch (error) { log(`v2 event ${String(event?.type)} failed: ${reason(error)}`); }
          }
          if (!abort.signal.aborted) log("v2 event stream ended; resubscribing");
        } catch (error) {
          if (!abort.signal.aborted) log(`v2 event stream failed: ${reason(error)}; resubscribing`);
          // Events missed while disconnected are lost; the next turn starts fresh. Replayed
          // events reuse this bridge and coordinator, whose message claims keep narration single.
        }
        if (abort.signal.aborted) break;
        await delay(retryMs, abort.signal);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
    })();
  } catch (cause) {
    await cleanup();
    throw cause;
  }
  return cleanup;
}

export default Plugin.define({ id: "open-vox", setup: (ctx) => setupOpenVoxV2(ctx) });
