import type { SpeechSink, Spawn } from "./speech-sink";
import { windowsSpawn } from "./speech-sink";
import type { Language } from "./speech-text";

/**
 * Mid-turn moments that need the user: OpenCode questions with options (spoken) and permission requests
 * (a short sound, never read aloud). Events are validated defensively; the host never awaits this handler.
 */
export type AttentionSettings = { narrateQuestions: boolean; permissionSound: boolean; narrationLanguage: Language };
export type AttentionOptions = {
  sink: SpeechSink;
  /** Plays the permission sound; failures are contained. */
  chime: () => void;
  settings: () => AttentionSettings;
  isPaused?: () => boolean;
  isEnabled?: () => boolean;
  log?: (message: string) => void;
};
export type Attention = {
  handle(event: unknown): void;
  /** Most recent question this instance spoke; repeat targets it while its audio is the retained one. */
  last(): { sessionID: string; messageID: string } | undefined;
};

const OPTIONS: Record<Language, string> = { es: "Opciones", en: "Options" };
const OR: Record<Language, string> = { es: "o", en: "or" };
const MAX_TRACKED = 256;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The question plus only the option labels (never descriptions or headers); undefined when nothing is speakable. */
export function questionText(questions: unknown, language: Language): string | undefined {
  if (!Array.isArray(questions)) return undefined;
  const parts: string[] = [];
  for (const item of questions) {
    const asked = text((item as { question?: unknown } | null)?.question);
    if (!asked) continue;
    const options = (item as { options?: unknown }).options;
    const labels = Array.isArray(options)
      ? options.map(o => text((o as { label?: unknown } | null)?.label)).filter((l): l is string => l !== undefined) : [];
    const head = /[.?!:;]$/.test(asked) ? asked : `${asked}.`;
    // The conjunction before the last option makes the list sound like a spoken choice.
    if (labels.length > 1) labels[labels.length - 1] = `${OR[language]} ${labels[labels.length - 1]}`;
    // One paragraph per piece: each block gets the synthesizer's structural pause, so the options are audibly separate.
    parts.push(labels.length ? [head, `${OPTIONS[language]}:`, ...labels].join("\n\n") : head);
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

/** Short system sound through PowerShell; resolves nothing and never rejects. */
export function windowsChime(spawn: Spawn = windowsSpawn): () => void {
  return () => {
    try {
      const proc = spawn(["-NoProfile", "-NonInteractive", "-Command",
        "[System.Media.SystemSounds]::Exclamation.Play();Start-Sleep -Milliseconds 1200"], "");
      proc.exited.catch(() => {});
    } catch {}
  };
}

/** Insertion-ordered set that forgets the oldest entry instead of growing without bound. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_TRACKED) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function createAttention(options: AttentionOptions): Attention {
  const questions = new Map<string, string>(); // requestID -> sessionID, kept for dedupe and cancellation
  const open = new Set<string>();
  const permissions = new Map<string, true>();
  let last: { sessionID: string; messageID: string } | undefined;
  const log = (message: string) => { try { options.log?.(message); } catch {} };

  const question = (props: Record<string, unknown>) => {
    const id = text(props.id), sessionID = text(props.sessionID);
    if (!id || !sessionID || questions.has(id)) return;
    const settings = options.settings();
    if (!settings.narrateQuestions) return;
    const spoken = questionText(props.questions, settings.narrationLanguage);
    if (!spoken) return;
    remember(questions, id, sessionID);
    last = { sessionID, messageID: `question-${id}` };
    open.add(id);
    if (open.size > MAX_TRACKED) open.delete(open.values().next().value!);
    log(`attention question session=${sessionID} request=${id} chars=${spoken.length}`);
    try {
      void Promise.resolve(options.sink({ sessionID, messageID: `question-${id}`, text: spoken })).catch(() => {});
    } catch {}
  };

  /** A dismissed question stops its audio; an answered one is still heard to the end (the user asked for 100%). */
  const rejected = (props: Record<string, unknown>) => {
    const id = text(props.requestID);
    if (!id || !open.delete(id)) return;
    const sessionID = questions.get(id);
    if (sessionID) { try { options.sink.stopSession?.(sessionID); } catch {} }
  };

  const permission = (props: Record<string, unknown>) => {
    const id = text(props.id);
    if (!id || permissions.has(id)) return;
    if (!options.settings().permissionSound || options.isPaused?.() || options.isEnabled?.() === false) return;
    remember(permissions, id, true);
    log(`attention permission request=${id}`);
    try { options.chime(); } catch {}
  };

  return {
    last: () => last,
    handle(event) {
      try {
        const e = event as { type?: unknown; properties?: unknown } | null | undefined;
        const props = e?.properties;
        if (!e || typeof e.type !== "string" || !props || typeof props !== "object") return;
        const p = props as Record<string, unknown>;
        if (e.type === "question.asked") question(p);
        else if (e.type === "question.rejected") rejected(p);
        else if (e.type === "question.replied") open.delete(text(p.requestID) ?? "");
        else if (e.type === "permission.asked" || e.type === "permission.updated") permission(p);
      } catch {}
    },
  };
}
