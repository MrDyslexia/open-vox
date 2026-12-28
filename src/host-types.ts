// Internal V1-shaped host data consumed by the coordinator and final-response selection.
// These replace the removed V1 SDK/plugin package types; the V2 bridge
// (`opencode-v2.ts`) translates OpenCode 2.x data into these shapes. Fields marked optional
// that are not read anywhere are carried only so fixtures may mirror real host records.

export type Session = {
  id: string;
  parentID?: string;
  revert?: unknown;
  time: { created: number; updated: number; compacting?: number };
  projectID?: string;
  directory?: string;
  title?: string;
  version?: string;
};

export type UserMessage = {
  id: string;
  sessionID: string;
  role: "user";
  time: { created: number };
  /** Host diff-summary metadata; only a non-object value is malformed. */
  summary?: unknown;
  agent?: string;
  model?: { providerID: string; modelID: string };
};

export type AssistantMessage = {
  id: string;
  sessionID: string;
  role: "assistant";
  parentID: string;
  time: { created: number; completed?: number };
  finish?: string;
  error?: unknown;
  /** Synthetic-summary flag; anything other than undefined/false is rejected. */
  summary?: unknown;
  modelID?: string;
  providerID?: string;
  mode?: string;
  path?: { cwd: string; root: string };
  cost?: number;
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
};

export type Message = UserMessage | AssistantMessage;

export type Part = {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  ignored?: boolean;
  [key: string]: unknown;
};

export type Event =
  | { type: "message.updated"; properties: { info: Message } }
  | { type: "message.removed"; properties: { sessionID: string; messageID?: string } }
  | { type: "message.part.updated"; properties: { part: { sessionID: string; [key: string]: unknown } } }
  | { type: "message.part.removed"; properties: { sessionID: string; messageID?: string; partID?: string } }
  | { type: "session.updated"; properties: { info: Session } }
  | { type: "session.deleted"; properties: { info: Pick<Session, "id"> & Partial<Session> } }
  | { type: "session.compacted"; properties: { sessionID: string } }
  | { type: "session.error"; properties: { sessionID?: string; error?: unknown } }
  /** Delivered by the host but deliberately ignored: idle is not proof of a final response. */
  | { type: "session.idle"; properties: { sessionID: string } }
  | { type: "tui.command.execute"; properties: { command: string } };

export type Hooks = {
  event?: (input: { event: Event }) => Promise<void>;
  dispose?: () => Promise<void>;
};
