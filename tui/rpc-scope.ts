// Pure helpers of the open-vox TUI (tui/open-vox.tsx), kept free of Solid/OpenTUI so they are
// testable without a renderer. Type-only imports: nothing here loads at runtime.
import type { Plugin } from "@opencode/plugin/tui";
import type { RGBA } from "@opentui/core";

export type LocationRef = ReturnType<Plugin.Context["data"]["location"]["default"]>;

/** The TUI's location: its own, or the host default when the TUI has none (as status-provider). */
export const resolveLocation = (ctx: {
  readonly location: LocationRef | undefined;
  readonly data: { readonly location: { default(): LocationRef } };
}): LocationRef => ctx.location ?? ctx.data.location.default();

/**
 * The command carried by an open-vox RPC `command` event, or `undefined` when the event is not
 * for this TUI location or its data has no string `command` (2.6.7 types JSON-Schema event data
 * as `Readonly<Record<string, unknown>>`). RPC events carry a public location (`directory`
 * only); a workspace, when the event carries one in its location or data, must equal ours.
 */
export function acceptCommandEvent(
  event: { readonly location: { readonly directory: string }; readonly data: Readonly<Record<string, unknown>> },
  location: LocationRef,
): string | undefined {
  if (event.location.directory !== location.directory) return undefined;
  const workspaceID = (event.location as { readonly workspaceID?: unknown }).workspaceID ?? event.data.workspaceID;
  if (workspaceID !== undefined && workspaceID !== location.workspaceID) return undefined;
  return typeof event.data.command === "string" ? event.data.command : undefined;
}

/**
 * The subset of the 2.6.7 `ResolvedTheme` (`ctx.theme`) the sidebar reads. `@opencode/theme` is an
 * optional peer that is not installed, so `ctx.theme` type-checks as `any`; the field paths were
 * checked against the theme the 2.6.7 host builds and its own sidebar usage
 * (`theme.text.muted`, `theme.text.feedback.error.base`, `theme.background.raised.base`).
 */
export type ThemeColor = RGBA | string;
export type SidebarTheme = {
  readonly text: {
    readonly base: ThemeColor;
    readonly muted: ThemeColor;
    readonly feedback: {
      readonly success: { readonly base: ThemeColor };
      readonly error: { readonly base: ThemeColor };
      readonly warning: { readonly base: ThemeColor };
    };
  };
  readonly background: { readonly base: ThemeColor; readonly raised: { readonly base: ThemeColor } };
};

/** Flat sidebar colors from the nested V2 theme (the V1 theme was flat under these names). */
export const sidebarPalette = (theme: SidebarTheme) => ({
  text: theme.text.base,
  textMuted: theme.text.muted,
  success: theme.text.feedback.success.base,
  error: theme.text.feedback.error.base,
  warning: theme.text.feedback.warning.base,
  background: theme.background.base,
  backgroundElement: theme.background.raised.base,
});
