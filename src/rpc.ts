// OpenCode V2 replaces the V1 `tui.command.execute` bus with plugin RPC. The encoded
// command strings are unchanged: the TUI calls `command`, the server answers through the
// `command` event. `@opencode/plugin/rpc` only re-exports `@opencode/schema/rpc` (no further
// imports), so the TUI plugin can still import this module cheaply. `Rpc.define` returns the
// definition unchanged after rejecting reserved `rpc.*` error names.
import { Rpc } from "@opencode/plugin/rpc";

const commandSchema = {
  type: "object",
  properties: { command: { type: "string" } },
  required: ["command"],
  additionalProperties: false,
} as const;

export const OPEN_VOX_RPC = Rpc.define({
  id: "open-vox",
  methods: {
    command: { input: commandSchema, output: { type: "object" } },
  },
  events: {
    command: { schema: commandSchema },
  },
});
