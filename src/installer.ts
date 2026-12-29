import { win32 } from "node:path";
import { applyEdits, modify, parseTree, type Node, type ParseError } from "jsonc-parser";
import { LEGACY, NAME } from "./brand";

export type InstallFs = {
  read: (path: string) => string | undefined;
  write: (path: string, data: string) => void;
  /** Removes a file, or a directory with everything under it. Missing paths are ignored. */
  remove: (path: string) => void;
  exists: (path: string) => boolean;
};
export type InstallOptions = {
  fs: InstallFs;
  /** OpenCode config directory, e.g. %USERPROFILE%\.config\opencode or $OPENCODE_CONFIG_DIR. */
  configDir: string;
  /** Absolute path of this repository checkout: the `plugins` entry OpenCode loads. */
  repoRoot: string;
};
/** `warnings` name legacy artifacts that could not be removed; the registration itself succeeded. */
export type InstallResult = { configFile: string; entry: string; changed: boolean; removedLegacy: boolean; warnings: string[] };
export type UninstallResult = { removed: string[]; removedLegacy: boolean; warnings: string[] };
export type InstallState = { registered: boolean; configFile?: string; legacy: boolean };

// OpenCode 2.6.7 loads a local directory listed in opencode.json `plugins` through its package.json
// `exports` (`./server`, `./tui`). Earlier installs copied loaders into the config dir instead; those
// files and their cli.json/tui.json registrations are removed on install and uninstall.
export const paths = (configDir: string) => ({
  opencodeJson: win32.join(configDir, "opencode.json"),
  opencodeJsonc: win32.join(configDir, "opencode.jsonc"),
  cliJson: win32.join(configDir, "cli.json"),
  tuiJson: win32.join(configDir, "tui.json"),
  legacyFiles: [
    win32.join(configDir, "plugins", `${NAME}.js`),
    win32.join(configDir, "plugins", LEGACY.pluginFile),
    win32.join(configDir, "tui-plugins", `${NAME}.tsx`),
    win32.join(configDir, "tui-plugins", LEGACY.tuiFile),
    win32.join(configDir, "tui-plugins", NAME),
  ],
  /** TUI registrations written by earlier installs (or copied by OpenCode from tui.json into cli.json). */
  legacyEntries: [
    win32.join(configDir, "tui-plugins", NAME),
    win32.join(configDir, "tui-plugins", `${NAME}.tsx`),
    win32.join(configDir, "tui-plugins", LEGACY.tuiFile),
  ],
});

/** Comparable form of a plugin path or file URL: backslashes, no trailing separator, case-insensitive (Windows). */
function normalizeSpec(spec: string): string {
  let value = spec.trim();
  if (/^file:\/\//i.test(value)) {
    try { value = decodeURIComponent(value.replace(/^file:\/\/\/?/i, "")); } catch { return spec; }
  }
  return value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
const entrySpec = (entry: unknown): string | undefined =>
  typeof entry === "string" ? entry : Array.isArray(entry) && typeof entry[0] === "string" ? entry[0] : undefined;
const matches = (entry: unknown, targets: string[]) => {
  const spec = entrySpec(entry);
  return spec !== undefined && targets.some((target) => normalizeSpec(target) === normalizeSpec(spec));
};

type Parsed = { root: Node; list?: Node };
/** Parses JSON/JSONC and locates `key`. Throws when the file is not an object or `key` is not a list. */
function parseConfig(raw: string, file: string, key: string): Parsed {
  const errors: ParseError[] = [];
  const root = parseTree(raw, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !root || root.type !== "object") throw new Error(`${file} could not be parsed as JSON/JSONC`);
  const property = root.children?.find((child) => child.children?.[0]?.value === key);
  const list = property?.children?.[1];
  if (list && list.type !== "array") throw new Error(`${file} "${key}" is not a list`);
  return { root, list };
}
const nodeValue = (node: Node): unknown =>
  node.type === "array" ? (node.children ?? []).map(nodeValue)
    : node.type === "object" ? Object.fromEntries((node.children ?? []).map((p) => [p.children![0]!.value, nodeValue(p.children![1]!)]))
      : node.value;
const eolOf = (raw: string) => (raw.includes("\r\n") ? "\r\n" : "\n");
const lineStart = (raw: string, offset: number) => raw.lastIndexOf("\n", offset - 1) + 1;
const splice = (raw: string, start: number, end: number, text = "") => raw.slice(0, start) + text + raw.slice(end);

/** Appends `entry` to the `key` list, touching only the inserted text (comments and layout are kept). */
function appendEntry(raw: string, parsed: Parsed, key: string, entry: string): string {
  const value = JSON.stringify(entry);
  const eol = eolOf(raw);
  const { list } = parsed;
  if (!list) {
    return applyEdits(raw, modify(raw, [key], [entry], { formattingOptions: { insertSpaces: true, tabSize: 2, eol } }));
  }
  const items = list.children ?? [];
  if (items.length === 0) return splice(raw, list.offset, list.offset + list.length, `[${value}]`);
  const last = items[items.length - 1]!;
  const end = last.offset + last.length;
  const before = raw.slice(lineStart(raw, last.offset), last.offset);
  if (raw.slice(list.offset + 1, items[0]!.offset).includes("\n") && before.trim() === "") {
    // One entry per line: add a new line after the last entry, keeping a trailing comment on its own entry.
    const newline = raw.indexOf("\n", end);
    const tail = raw.slice(end, newline < 0 ? list.offset + list.length : newline).replace(/\r$/, "");
    const comment = tail.search(/\/[/*]/);
    if (comment < 0) return splice(raw, end, end, `,${eol}${before}${value}`);
    const hasComma = tail.slice(0, comment).includes(",");
    const at = end + tail.length;
    return splice(splice(raw, at, at, `${eol}${before}${value}`), end, end, hasComma ? "" : ",");
  }
  return splice(raw, end, end, `, ${value}`);
}

/** Removes one list item, deleting its whole line when it sits alone on one, and keeps the list valid JSON. */
function removeItem(raw: string, items: Node[], index: number): string {
  const item = items[index]!;
  const end = item.offset + item.length;
  const start = lineStart(raw, item.offset);
  const newline = raw.indexOf("\n", end);
  const ownLine = raw.slice(start, item.offset).trim() === "" && newline >= 0 && /^\s*,?\s*$/.test(raw.slice(end, newline));
  if (ownLine) {
    let next = splice(raw, start, newline + 1);
    const prev = items[index - 1];
    if (index === items.length - 1 && prev && !/^\s*,/.test(raw.slice(end))) {
      // The removed item was last without a trailing comma: drop the comma it left on the previous item.
      const prevEnd = prev.offset + prev.length;
      const comma = next.slice(prevEnd).match(/^\s*,/);
      if (comma) next = splice(next, prevEnd + comma[0].length - 1, prevEnd + comma[0].length);
    }
    return next;
  }
  if (index > 0) return splice(raw, items[index - 1]!.offset + items[index - 1]!.length, end);
  if (items.length > 1) return splice(raw, item.offset, items[1]!.offset);
  const comma = raw.slice(end).match(/^\s*,/);
  return splice(raw, item.offset, end + (comma ? comma[0].length : 0));
}

/**
 * Removes every `key` entry matching one of `targets`; returns the input unchanged when none match. Throws on unparsable input.
 * With `dropEmptyKey`, a `key` list emptied by this removal is deleted together with its property (one that was already
 * empty, or still has entries, stays).
 */
function removeEntries(raw: string, file: string, key: string, targets: string[], dropEmptyKey = false): string {
  let next = raw;
  for (;;) {
    const parsed = parseConfig(next, file, key);
    const items = parsed.list?.children ?? [];
    let index = items.length - 1;
    while (index >= 0 && !matches(nodeValue(items[index]!), targets)) index--;
    if (index >= 0) { next = removeItem(next, items, index); continue; }
    if (!dropEmptyKey || next === raw || !parsed.list || items.length > 0) return next;
    const properties = parsed.root.children ?? [];
    return removeItem(next, properties, properties.findIndex((property) => property.children?.[1] === parsed.list));
  }
}

const registeredIn = (raw: string, file: string, repoRoot: string): boolean => {
  try {
    return (parseConfig(raw, file, "plugins").list?.children ?? []).some((item) => matches(nodeValue(item), [repoRoot]));
  } catch {
    return false;
  }
};

/** The OpenCode config file to register in: opencode.json, or an existing opencode.jsonc when there is no opencode.json. */
function configFileFor(fs: InstallFs, configDir: string): string {
  const p = paths(configDir);
  return !fs.exists(p.opencodeJson) && fs.exists(p.opencodeJsonc) ? p.opencodeJsonc : p.opencodeJson;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Removes files and cli.json/tui.json entries left by earlier installs. Unparsable JSON files are left untouched; a failed removal or write becomes a warning. */
function removeLegacy(fs: InstallFs, configDir: string): { removed: boolean; warnings: string[] } {
  const p = paths(configDir);
  let removed = false;
  const warnings: string[] = [];
  for (const path of p.legacyFiles) {
    if (!fs.exists(path)) continue;
    try {
      fs.remove(path);
      removed = true;
    } catch (error) {
      warnings.push(`could not remove old file ${path}: ${message(error)}; delete it manually`);
    }
  }
  for (const [path, key] of [[p.cliJson, "plugins"], [p.tuiJson, "plugin"]] as const) {
    const raw = fs.read(path);
    if (raw === undefined) continue;
    let next: string;
    try {
      next = removeEntries(raw, win32.basename(path), key, p.legacyEntries);
    } catch {
      continue; // A file we cannot parse is left untouched.
    }
    if (next === raw) continue;
    try {
      fs.write(path, next);
      removed = true;
    } catch (error) {
      warnings.push(`could not remove old open-vox entries from ${path}: ${message(error)}; remove them manually`);
    }
  }
  return { removed, warnings };
}

/**
 * Registers the checkout in opencode.json `plugins` (idempotent: a registration already in opencode.json or opencode.jsonc
 * counts) and removes earlier install artifacts. Throws, changing nothing, when the config cannot be edited safely.
 */
export function install(options: InstallOptions): InstallResult {
  const { fs, configDir, repoRoot } = options;
  const p = paths(configDir);
  for (const existing of [p.opencodeJson, p.opencodeJsonc]) {
    const raw = fs.read(existing);
    if (raw !== undefined && registeredIn(raw, existing, repoRoot)) {
      const legacy = removeLegacy(fs, configDir);
      return { configFile: existing, entry: repoRoot, changed: false, removedLegacy: legacy.removed, warnings: legacy.warnings };
    }
  }
  const configFile = configFileFor(fs, configDir);
  const file = win32.basename(configFile);
  const raw = fs.read(configFile);
  let next: string;
  if (raw === undefined) {
    next = JSON.stringify({ plugins: [repoRoot] }, null, 2) + "\n";
  } else {
    let parsed: Parsed;
    try {
      parsed = parseConfig(raw, file, "plugins");
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; add "${repoRoot}" to its "plugins" list manually`);
    }
    next = appendEntry(raw, parsed, "plugins", repoRoot);
  }
  fs.write(configFile, next);
  const legacy = removeLegacy(fs, configDir);
  return { configFile, entry: repoRoot, changed: true, removedLegacy: legacy.removed, warnings: legacy.warnings };
}

/** Removes the checkout from opencode.json/opencode.jsonc `plugins` and earlier install artifacts; other entries stay. */
export function uninstall(options: InstallOptions): UninstallResult {
  const { fs, configDir, repoRoot } = options;
  const p = paths(configDir);
  const result: UninstallResult = { removed: [], removedLegacy: false, warnings: [] };
  for (const configFile of [p.opencodeJson, p.opencodeJsonc]) {
    const raw = fs.read(configFile);
    if (raw === undefined) continue;
    try {
      const next = removeEntries(raw, win32.basename(configFile), "plugins", [repoRoot], true);
      if (next !== raw) { fs.write(configFile, next); result.removed.push(configFile); }
    } catch (error) {
      result.warnings.push(`${error instanceof Error ? error.message : String(error)}; remove "${repoRoot}" from its "plugins" list manually`);
    }
  }
  const legacy = removeLegacy(fs, configDir);
  result.removedLegacy = legacy.removed;
  result.warnings.push(...legacy.warnings);
  return result;
}

export function inspectInstall(options: InstallOptions): InstallState {
  const { fs, configDir, repoRoot } = options;
  const p = paths(configDir);
  const legacy = p.legacyFiles.some((path) => fs.exists(path));
  for (const configFile of [p.opencodeJson, p.opencodeJsonc]) {
    const raw = fs.read(configFile);
    if (raw === undefined) continue;
    try {
      const items = parseConfig(raw, configFile, "plugins").list?.children ?? [];
      if (items.some((item) => matches(nodeValue(item), [repoRoot]))) return { registered: true, configFile, legacy };
    } catch {}
  }
  return { registered: false, legacy };
}
