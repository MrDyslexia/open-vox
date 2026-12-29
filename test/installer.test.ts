import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inspectInstall, install, uninstall, type InstallFs } from "../src/installer";

/** In-memory fs; removing a directory path removes everything under it, like `rm -r`. */
function memoryFs(initial: Record<string, string> = {}): InstallFs & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  const under = (dir: string, path: string) => path === dir || path.startsWith(dir + "\\");
  return {
    files,
    read: (path) => files.get(path),
    write: (path, data) => { files.set(path, data); },
    remove: (path) => { for (const key of [...files.keys()]) if (under(path, key)) files.delete(key); },
    exists: (path) => [...files.keys()].some((key) => under(path, key)),
  };
}
const CFG = "C:\\u\\.config\\opencode";
const ROOT = "C:\\repo\\open-vox";
const base = { configDir: CFG, repoRoot: ROOT };
const OC = `${CFG}\\opencode.json`;
const OCC = `${CFG}\\opencode.jsonc`;
const CLI_JSON = `${CFG}\\cli.json`;
const TUI_JSON = `${CFG}\\tui.json`;
const PLUGIN_JS = `${CFG}\\plugins\\open-vox.js`;
const TUI_DIR_FILE = `${CFG}\\tui-plugins\\open-vox\\tui.tsx`;
const V1_TUI_FILE = `${CFG}\\tui-plugins\\open-vox.tsx`;
const OLD_PLUGIN = `${CFG}\\plugins\\agentvoz.js`;
const OLD_TUI = `${CFG}\\tui-plugins\\agentvoz.tsx`;
const TUI_ENTRY = "file:///C:/u/.config/opencode/tui-plugins/open-vox";
const json = (fs: { files: Map<string, string> }, path: string) => JSON.parse(fs.files.get(path)!);

describe("packaging (S7)", () => {
  const root = join(import.meta.dir, "..");
  test("package.json maps ./server and ./tui exports and declares oc-plugin", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.name).toBe("open-vox");
    expect(pkg.exports).toEqual({ "./server": "./src/opencode-v2.ts", "./tui": "./tui/open-vox.tsx" });
    expect(pkg["oc-plugin"]).toEqual(["server", "tui"]);
  });
  test("the repository directory resolves open-vox/server and open-vox/tui like the OpenCode host does", () => {
    expect(Bun.resolveSync("open-vox/server", root)).toBe(join(root, "src", "opencode-v2.ts"));
    expect(Bun.resolveSync("open-vox/tui", root)).toBe(join(root, "tui", "open-vox.tsx"));
  });
});

describe("install", () => {
  test("creates opencode.json with exactly the repository entry when no config exists", () => {
    const fs = memoryFs();
    const result = install({ ...base, fs });
    expect(json(fs, OC)).toEqual({ plugins: [ROOT] });
    expect(result).toEqual({ configFile: OC, entry: ROOT, changed: true, removedLegacy: false });
    expect([...fs.files.keys()]).toEqual([OC]);
  });
  test("adds exactly one entry and preserves every other key and plugin", () => {
    const original = { $schema: "s", model: "m", plugins: ["other", ["tuple", { a: 1 }]], provider: { x: { y: 1 } } };
    const fs = memoryFs({ [OC]: JSON.stringify(original, null, 2) + "\n" });
    install({ ...base, fs });
    expect(json(fs, OC)).toEqual({ ...original, plugins: ["other", ["tuple", { a: 1 }], ROOT] });
  });
  test("adds a plugins list when the config has none", () => {
    const fs = memoryFs({ [OC]: '{\n  "model": "m"\n}\n' });
    install({ ...base, fs });
    expect(json(fs, OC)).toEqual({ model: "m", plugins: [ROOT] });
  });
  test("a second install is a no-op", () => {
    const fs = memoryFs({ [OC]: JSON.stringify({ plugins: ["other"] }) });
    install({ ...base, fs });
    const snapshot = new Map(fs.files);
    const again = install({ ...base, fs });
    expect(fs.files).toEqual(snapshot);
    expect(again.changed).toBe(false);
  });
  test.each([
    ["forward slashes", "C:/repo/open-vox"],
    ["trailing slash and other case", "c:\\Repo\\open-vox\\"],
    ["file URL", "file:///C:/repo/open-vox"],
    ["tuple with options", ["C:\\repo\\open-vox", { a: 1 }]],
  ])("an existing equivalent entry (%s) is not duplicated", (_label, entry) => {
    const raw = JSON.stringify({ plugins: [entry] });
    const fs = memoryFs({ [OC]: raw });
    expect(install({ ...base, fs }).changed).toBe(false);
    expect(fs.files.get(OC)).toBe(raw);
  });
  test("edits an existing opencode.jsonc keeping its comments and formatting, without creating opencode.json", () => {
    const raw = '{\n  // my model\n  "model": "m",\n  "plugins": [\n    "other", // keep me\n  ],\n}\n';
    const fs = memoryFs({ [OCC]: raw });
    const result = install({ ...base, fs });
    const out = fs.files.get(OCC)!;
    expect(result.configFile).toBe(OCC);
    expect(fs.files.has(OC)).toBe(false);
    expect(out).toContain("// my model");
    expect(out).toContain('"other", // keep me');
    expect(out).toContain(JSON.stringify(ROOT));
    expect(out.indexOf(JSON.stringify(ROOT))).toBeGreaterThan(out.indexOf('"other"'));
    expect(out.startsWith('{\n  // my model\n  "model": "m",\n  "plugins": [\n    "other"')).toBe(true);
  });
  test("prefers opencode.json when both config files exist", () => {
    const fs = memoryFs({ [OC]: "{}", [OCC]: "{}" });
    expect(install({ ...base, fs }).configFile).toBe(OC);
    expect(fs.files.get(OCC)).toBe("{}");
  });
  test.each([
    ["syntax error", "{ nope"],
    ["not an object", "[]"],
    ["plugins is not a list", '{ "plugins": "x" }'],
  ])("refuses a config it cannot edit safely (%s) and changes nothing", (_label, raw) => {
    const fs = memoryFs({ [OC]: raw, [PLUGIN_JS]: "old" });
    const snapshot = new Map(fs.files);
    expect(() => install({ ...base, fs })).toThrow(/opencode\.json/);
    expect(fs.files).toEqual(snapshot);
  });
  test("honors the given config directory", () => {
    const fs = memoryFs();
    install({ ...base, configDir: "D:\\iso", fs });
    expect(json(fs, "D:\\iso\\opencode.json")).toEqual({ plugins: [ROOT] });
  });
});

describe("legacy cleanup", () => {
  const legacyFs = () => memoryFs({
    [PLUGIN_JS]: "old", [OLD_PLUGIN]: "old", [`${CFG}\\plugins\\mine.js`]: "keep",
    [V1_TUI_FILE]: "old", [OLD_TUI]: "old", [TUI_DIR_FILE]: "old", [`${CFG}\\tui-plugins\\open-vox\\extra.ts`]: "old",
    [`${CFG}\\tui-plugins\\other.tsx`]: "keep",
    [CLI_JSON]: JSON.stringify({ plugins: ["other", TUI_ENTRY, V1_TUI_FILE], animations: true }),
    [TUI_JSON]: JSON.stringify({ theme: "t", plugin: ["other", V1_TUI_FILE, OLD_TUI] }),
  });
  const expectClean = (fs: ReturnType<typeof memoryFs>) => {
    for (const path of [PLUGIN_JS, OLD_PLUGIN, V1_TUI_FILE, OLD_TUI, `${CFG}\\tui-plugins\\open-vox`]) expect(fs.exists(path)).toBe(false);
    expect(fs.files.get(`${CFG}\\plugins\\mine.js`)).toBe("keep");
    expect(fs.files.get(`${CFG}\\tui-plugins\\other.tsx`)).toBe("keep");
    expect(json(fs, CLI_JSON)).toEqual({ plugins: ["other"], animations: true });
    expect(json(fs, TUI_JSON)).toEqual({ theme: "t", plugin: ["other"] });
  };
  test("install removes legacy loaders, sidebar copies and their cli.json/tui.json entries, keeping everything else", () => {
    const fs = legacyFs();
    expect(install({ ...base, fs }).removedLegacy).toBe(true);
    expectClean(fs);
    expect(json(fs, OC)).toEqual({ plugins: [ROOT] });
  });
  test("uninstall removes the same legacy artifacts", () => {
    const fs = legacyFs();
    expect(uninstall({ ...base, fs }).removedLegacy).toBe(true);
    expectClean(fs);
    expect(fs.files.has(OC)).toBe(false);
  });
  test("cli.json and tui.json comments survive the cleanup", () => {
    const fs = memoryFs({ [CLI_JSON]: `{\n  // c\n  "plugins": ["other", "${TUI_ENTRY}"]\n}\n` });
    install({ ...base, fs });
    expect(fs.files.get(CLI_JSON)).toContain("// c");
    expect(fs.files.get(CLI_JSON)).not.toContain(TUI_ENTRY);
  });
  test("a clean install reports no legacy removal and does not create cli.json or tui.json", () => {
    const fs = memoryFs();
    expect(install({ ...base, fs }).removedLegacy).toBe(false);
    expect(fs.files.has(CLI_JSON)).toBe(false);
    expect(fs.files.has(TUI_JSON)).toBe(false);
  });
  test("malformed cli.json and tui.json are left untouched and do not block the install", () => {
    const fs = memoryFs({ [CLI_JSON]: "{ nope", [TUI_JSON]: "{ nope", [PLUGIN_JS]: "old" });
    install({ ...base, fs });
    expect(fs.files.get(CLI_JSON)).toBe("{ nope");
    expect(fs.files.get(TUI_JSON)).toBe("{ nope");
    expect(fs.files.has(PLUGIN_JS)).toBe(false);
    expect(json(fs, OC)).toEqual({ plugins: [ROOT] });
  });
});

describe("uninstall and inspect", () => {
  test("removes only the repository entry (any equivalent spelling) and keeps other plugins and keys", () => {
    const fs = memoryFs({ [OC]: JSON.stringify({ model: "m", plugins: ["other", ROOT, "C:/repo/open-vox/", "C:\\repo\\open-vox-fork"] }) });
    const result = uninstall({ ...base, fs });
    expect(json(fs, OC)).toEqual({ model: "m", plugins: ["other", "C:\\repo\\open-vox-fork"] });
    expect(result).toEqual({ removed: [OC], removedLegacy: false, warnings: [] });
  });
  test("removes the entry from both opencode.json and opencode.jsonc, keeping jsonc comments", () => {
    const fs = memoryFs({
      [OC]: JSON.stringify({ plugins: [ROOT] }),
      [OCC]: `{\n  // c\n  "plugins": ["other", ${JSON.stringify(ROOT)}],\n}\n`,
    });
    expect(uninstall({ ...base, fs }).removed).toEqual([OC, OCC]);
    expect(json(fs, OC)).toEqual({ plugins: [] });
    expect(fs.files.get(OCC)).toContain("// c");
    expect(fs.files.get(OCC)).not.toContain(JSON.stringify(ROOT));
  });
  test("install then uninstall restores the original config text", () => {
    const raw = JSON.stringify({ model: "m", plugins: ["other"] }, null, 2) + "\n";
    const fs = memoryFs({ [OC]: raw });
    install({ ...base, fs });
    uninstall({ ...base, fs });
    expect(fs.files.get(OC)).toBe(raw);
  });
  test("uninstalling when nothing is installed changes nothing", () => {
    const fs = memoryFs({ [OC]: '{ "plugins": ["other"] }' });
    expect(uninstall({ ...base, fs })).toEqual({ removed: [], removedLegacy: false, warnings: [] });
    expect([...fs.files.entries()]).toEqual([[OC, '{ "plugins": ["other"] }']]);
  });
  test("an unparsable opencode.json is reported and left untouched", () => {
    const fs = memoryFs({ [OC]: "{ nope" });
    const result = uninstall({ ...base, fs });
    expect(result.warnings.join(" ")).toMatch(/opencode\.json/);
    expect(fs.files.get(OC)).toBe("{ nope");
  });
  test("inspect reports registration and leftover legacy files", () => {
    const fs = memoryFs({ [PLUGIN_JS]: "old" });
    expect(inspectInstall({ ...base, fs })).toEqual({ registered: false, legacy: true });
    install({ ...base, fs });
    expect(inspectInstall({ ...base, fs })).toEqual({ registered: true, configFile: OC, legacy: false });
  });
});
