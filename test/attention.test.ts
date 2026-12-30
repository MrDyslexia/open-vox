import { describe, expect, test } from "bun:test";
import { createAttention, questionText, windowsChime } from "../src/attention";
import { createOpenVox } from "../src/plugin";
import { createNarrationPlan } from "../src/markdown-narration";
import { defaultNarrationPolicies } from "../src/narration-plan";
import { decodeCommand, encodeCommand } from "../src/repeat-control";
import type { SpeechSink } from "../src/speech-sink";

type Settings = { narrateQuestions: boolean; permissionSound: boolean; narrationLanguage: "es" | "en" };

function harness(initial: Partial<Settings> = {}, state: { paused?: boolean; enabled?: boolean } = {}) {
  const spoken: { sessionID: string; messageID: string; text: string }[] = [];
  const stopped: string[] = [];
  let chimes = 0;
  const settings: Settings = { narrateQuestions: true, permissionSound: true, narrationLanguage: "es", ...initial };
  const sink = ((s: { sessionID: string; messageID: string; text: string }) => { spoken.push(s); return Promise.resolve(); }) as unknown as SpeechSink;
  sink.stop = () => {};
  sink.stopSession = (id) => { stopped.push(id); };
  const attention = createAttention({
    sink, chime: () => { chimes++; }, settings: () => settings,
    isPaused: () => state.paused === true, isEnabled: () => state.enabled !== false,
  });
  return { attention, spoken, stopped, chimes: () => chimes, settings, state, sink };
}

const asked = (id: string, questions: unknown, sessionID = "ses_a") =>
  ({ type: "question.asked", properties: { id, sessionID, questions } }) as any;
const question = (text: string, labels: string[], extra: object = {}) =>
  ({ question: text, header: "H", options: labels.map(label => ({ label, description: `desc ${label}` })), ...extra });

describe("questionText", () => {
  test("speaks the question and only the option labels", () => {
    expect(questionText([question("¿Qué motor usar?", ["Kokoro", "Piper"])] as any, "es"))
      .toBe("¿Qué motor usar?\n\nOpciones:\n\nKokoro\n\no Piper");
    expect(questionText([question("Which engine", ["Kokoro", "Piper"])] as any, "en"))
      .toBe("Which engine.\n\nOptions:\n\nKokoro\n\nor Piper");
  });
  test("never speaks option descriptions or the header", () => {
    const text = questionText([question("¿Continuar?", ["Sí", "No"])] as any, "es");
    expect(text).not.toContain("desc");
    expect(text).not.toContain("H ");
  });
  test("each piece is its own paragraph so the synthesizer inserts a structural pause between them", () => {
    const plan = createNarrationPlan(questionText([question("¿Qué animal?", ["Perro", "Gato"])] as any, "es")!, "es", defaultNarrationPolicies);
    expect(plan.blocks.map(b => b.segments.map(s => s.text).join(""))).toEqual(["¿Qué animal?", "Opciones:", "Perro", "o Gato"]);
  });
  test("a question without options is just the question; several questions are joined in order", () => {
    expect(questionText([question("¿Listo?", [])] as any, "es")).toBe("¿Listo?");
    expect(questionText([question("Uno?", ["a"]), question("Dos?", ["b", "c"])] as any, "es"))
      .toBe("Uno?\n\nOpciones:\n\na\n\nDos?\n\nOpciones:\n\nb\n\no c");
  });
  test("returns undefined for malformed or empty input", () => {
    for (const bad of [undefined, null, [], "x", [{}], [{ question: "" }], [{ question: 3 }]])
      expect(questionText(bad as any, "es")).toBeUndefined();
  });
  test("ignores malformed options but keeps valid labels", () => {
    expect(questionText([{ question: "¿Cuál?", options: [{ label: "A" }, { label: "" }, null, { label: 3 }, { label: "B" }] }] as any, "es"))
      .toBe("¿Cuál?\n\nOpciones:\n\nA\n\no B");
  });
});

describe("question narration", () => {
  test("question.asked is spoken once with a stable per-request message id", async () => {
    const h = harness();
    const event = asked("q1", [question("¿Qué motor usar?", ["Kokoro", "Piper"])]);
    h.attention.handle(event); h.attention.handle(event);
    expect(h.spoken).toEqual([{ sessionID: "ses_a", messageID: "question-q1", text: "¿Qué motor usar?\n\nOpciones:\n\nKokoro\n\no Piper" }]);
  });
  test("uses the configured narration language", () => {
    const h = harness({ narrationLanguage: "en" });
    h.attention.handle(asked("q1", [question("Which engine", ["A", "B"])]));
    expect(h.spoken[0]!.text).toBe("Which engine.\n\nOptions:\n\nA\n\nor B");
  });
  test("is silent when narrateQuestions is off, and reacts to the setting live", () => {
    const h = harness({ narrateQuestions: false });
    h.attention.handle(asked("q1", [question("¿A?", ["x"])]));
    expect(h.spoken).toEqual([]);
    h.settings.narrateQuestions = true;
    h.attention.handle(asked("q2", [question("¿B?", ["x"])]));
    expect(h.spoken).toHaveLength(1);
  });
  test("malformed events are ignored without throwing", () => {
    const h = harness();
    for (const e of [
      { type: "question.asked" }, { type: "question.asked", properties: null },
      { type: "question.asked", properties: { id: "", sessionID: "s", questions: [question("q", [])] } },
      { type: "question.asked", properties: { id: "q", sessionID: "", questions: [question("q", [])] } },
      { type: "question.asked", properties: { id: "q", sessionID: "s", questions: [] } },
      null, undefined, 3,
    ]) expect(() => h.attention.handle(e as any)).not.toThrow();
    expect(h.spoken).toEqual([]);
  });
  test("a rejecting sink never escapes", async () => {
    const h = harness();
    const failing = (() => Promise.reject(new Error("boom"))) as unknown as SpeechSink;
    failing.stop = () => {};
    const attention = createAttention({ sink: failing, chime: () => {}, settings: () => h.settings });
    expect(() => attention.handle(asked("q1", [question("¿A?", ["x"])]))).not.toThrow();
    await Promise.resolve();
  });
  test("a throwing sink never escapes", () => {
    const h = harness();
    const failing = (() => { throw new Error("boom"); }) as unknown as SpeechSink;
    failing.stop = () => {};
    const attention = createAttention({ sink: failing, chime: () => {}, settings: () => h.settings });
    expect(() => attention.handle(asked("q1", [question("¿A?", ["x"])]))).not.toThrow();
  });
  test("a rejected question stops only that session's audio; an answered one is heard to the end", () => {
    const h = harness();
    h.attention.handle(asked("q1", [question("¿A?", ["x"])], "ses_a"));
    h.attention.handle({ type: "question.replied", properties: { sessionID: "ses_a", requestID: "q1", answers: [] } } as any);
    expect(h.stopped).toEqual([]);
    h.attention.handle(asked("q2", [question("¿B?", ["x"])], "ses_b"));
    h.attention.handle({ type: "question.rejected", properties: { sessionID: "ses_b", requestID: "q2" } } as any);
    expect(h.stopped).toEqual(["ses_b"]);
  });
  test("a rejection for an unknown or already closed request does nothing", () => {
    const h = harness();
    h.attention.handle({ type: "question.rejected", properties: { sessionID: "ses_a", requestID: "nope" } } as any);
    h.attention.handle(asked("q1", [question("¿A?", ["x"])]));
    const reject = { type: "question.rejected", properties: { sessionID: "ses_a", requestID: "q1" } } as any;
    h.attention.handle(reject); h.attention.handle(reject);
    expect(h.stopped).toEqual(["ses_a"]);
  });
  test("last() reports the most recent spoken question", () => {
    const h = harness();
    expect(h.attention.last()).toBeUndefined();
    h.attention.handle(asked("q1", [question("¿A?", ["x"])], "ses_a"));
    h.attention.handle(asked("q2", [question("¿B?", ["x"])], "ses_b"));
    expect(h.attention.last()).toEqual({ sessionID: "ses_b", messageID: "question-q2" });
  });  test("bounded memory: ids past the cap are still spoken once and never grow without limit", () => {
    const h = harness();
    for (let i = 0; i < 600; i++) h.attention.handle(asked(`q${i}`, [question("¿A?", ["x"])]));
    expect(h.spoken).toHaveLength(600);
    const before = h.spoken.length;
    h.attention.handle(asked("q599", [question("¿A?", ["x"])]));
    expect(h.spoken).toHaveLength(before);
  });
});

describe("permission sound", () => {
  const perm = (type: string, id: string) => ({ type, properties: { id, sessionID: "ses_a" } }) as any;
  test("permission.asked and permission.updated each chime once per request", () => {
    const h = harness();
    h.attention.handle(perm("permission.asked", "p1")); h.attention.handle(perm("permission.asked", "p1"));
    h.attention.handle(perm("permission.updated", "p2"));
    expect(h.chimes()).toBe(2);
    expect(h.spoken).toEqual([]);
  });
  test("is silent when permissionSound is off, paused or the service is off", () => {
    const off = harness({ permissionSound: false });
    off.attention.handle(perm("permission.asked", "p1"));
    const paused = harness({}, { paused: true });
    paused.attention.handle(perm("permission.asked", "p1"));
    const disabled = harness({}, { enabled: false });
    disabled.attention.handle(perm("permission.asked", "p1"));
    expect(off.chimes() + paused.chimes() + disabled.chimes()).toBe(0);
  });
  test("malformed permission events and a throwing chime are contained", () => {
    const h = harness();
    expect(() => h.attention.handle({ type: "permission.asked", properties: {} } as any)).not.toThrow();
    const attention = createAttention({ sink: h.sink, chime: () => { throw new Error("x"); }, settings: () => h.settings });
    expect(() => attention.handle(perm("permission.asked", "p1"))).not.toThrow();
    expect(h.chimes()).toBe(0);
  });
  test("windowsChime plays a system sound through PowerShell and never rejects", async () => {
    const calls: { args: string[]; stdin: string }[] = [];
    windowsChime(((args: string[], stdin: string) => { calls.push({ args, stdin }); return { exited: Promise.reject(new Error("x")), kill() {} }; }) as any)();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.join(" ")).toContain("SystemSounds");
    await Promise.resolve();
  });
});

describe("plugin wiring", () => {
  test("createOpenVox forwards question and permission events to attention alongside the coordinator", async () => {
    const h = harness();
    const client = { session: { get: async () => ({ error: "x" }), message: async () => ({ error: "x" }) } } as any;
    const hooks = createOpenVox(client, "/d", h.sink, undefined, undefined, h.attention);
    await hooks.event!({ event: asked("q1", [question("¿A?", ["x"])]) } as any);
    await hooks.event!({ event: { type: "permission.asked", properties: { id: "p1", sessionID: "ses_a" } } } as any);
    expect(h.spoken).toHaveLength(1);
    expect(h.chimes()).toBe(1);
    await hooks.dispose?.();
  });

  test("repeat replays the retained question audio even though no final response exists yet", async () => {
    const h = harness();
    const repeats: [string, number][] = [];
    h.sink.status = () => ({ sessionID: "ses_a", revision: 7, messageID: "question-q1" });
    h.sink.repeat = async (s, r) => { repeats.push([s, r]); };
    const replies: any[] = [];
    const client = { session: { get: async () => ({ error: "x" }), message: async () => ({ error: "x" }), messages: async () => ({ data: [] }) } } as any;
    const hooks = createOpenVox(client, "/d", h.sink, undefined,
      { instance: "i1", publish: async c => { replies.push(decodeCommand(c)); } }, h.attention);
    await hooks.event!({ event: asked("q1", [question("¿A?", ["x"])]) } as any);
    const send = (m: object) => hooks.event!({ event: { type: "tui.command.execute", properties: {
      command: encodeCommand({ ...m, expires: Date.now() + 1500 } as any) } } } as any);
    await send({ kind: "hello", sessionID: "ses_a", challenge: "c" });
    expect(replies.at(-1)).toMatchObject({ revision: 7, messageID: "question-q1" });
    await send({ kind: "repeat", instance: "i1", sessionID: "ses_a", revision: 7, messageID: "question-q1", requestID: "r1" });
    expect(repeats).toEqual([["ses_a", 7]]);
    await hooks.dispose?.();
  });
});
