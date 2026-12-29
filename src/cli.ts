#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG, KOKORO_VOICES, MAX_SPEED, MIN_SPEED, appHome, configPath, readConfig, runtimeProfileRefusal, writeConfig, writeRuntimeProfile, validToneVoice, validToneWeight,
  type Config, type ConfigPatch, type EngineName,
} from "./config";
import { envValue, legacyHomeMigration } from "./brand";
import { inspectInstall, install, uninstall, type InstallFs } from "./installer";
import { resolveKokoro } from "./kokoro-engine";
import { resolvePiper } from "./piper-engine";
import { nodeDownload, nodeRun, nodeNarrationDownload, nodeNarrationFs, nodeNarrationRun, narrationProbeArgs, setupKokoro, setupNarration, setupPiper } from "./setup";
import { assertLidDirectory, fileFingerprint, inspectNarration, type NarrationReadiness } from "./narration-assets";
import { assertOnnxLidStructure, inspectNarrationOnnx } from "./narration-onnx-assets";
import { nodeNarrationOnnxFs, onnxProbeArgs, setupNarrationOnnx } from "./setup-onnx";
import { inspectGpuProfile, type GpuProfileStatus, type GpuRoleStatus } from "./gpu-runtime";
import { nodeSetupGpu } from "./setup-gpu";

export type CliDeps = {
  out: (line: string) => void;
  err: (line: string) => void;
  readConfig: () => Config;
  writeConfig: (patch: ConfigPatch) => Config;
  configPath: string;
  installFs: InstallFs;
  configDir: string;
  repoRoot: string;
  exists: (path: string) => boolean;
  env: Record<string, string | undefined>;
  platform?: string;
  say: (text: string) => Promise<void>;
  /** Moves the pre-rename data folder to its new location, when applicable. Throws on failure. */
  migrateHome: () => { from: string; to: string } | undefined;
  setup: (what: "kokoro" | "piper" | "narration" | "narration-onnx" | "gpu", options?: { lidSource?: string; kokoroOnly?: boolean }) => Promise<void>;
  gpuStatus?: (home: string) => GpuProfileStatus;
  narrationStatus?: (home: string) => Promise<NarrationReadiness>;
  /** Optional ONNX readiness; when absent the doctor prints no ONNX line at all. */
  narrationOnnxStatus?: (home: string) => Promise<NarrationReadiness>;
};

const ENGINES: readonly EngineName[] = ["auto", "kokoro", "piper", "sapi"];

export const HELP = `Usage: open-vox <command>

Setup
  install [--config-dir <dir>]              Add this checkout to OpenCode's opencode.json "plugins" (server + sidebar)
  uninstall [--config-dir <dir>]            Remove that entry and files left by older installs
  setup kokoro|piper                        Download a local neural voice engine
  setup narration                           Explicit pinned local LID + isolated CPU environment (~2 GB estimate)
  setup narration-onnx --lid-source <dir>   Explicit ONNX FP32 LID (~709 MB, local source, no torch); does not activate it
  setup gpu [--kokoro-only]                 Create NEW hash-locked CUDA13 envs (12 GiB free required); --kokoro-only skips the LID env; no activation
  doctor                                    Check the installation
  status                                    Show current settings

Controls (apply immediately, no restart)
  voice [<id>] | voice es|en <id>           Show or change the voice (see "voices")
  voices                                    List available voices
  tone [es|en]                              Show tone donors and weights (Kokoro plans only)
  tone es|en <donor> <0-1> | tone es|en off  Set or disable experimental style interpolation
  speed <0.5-2>                             Synthesis speed (separate rate control)
  engine auto|kokoro|piper|sapi             Speech engine
  language es|en                           Narration base language (one voice per utterance)
  narration-backend [torch|onnx]           Show or select the contextual LID backend (default torch; onnx needs setup narration-onnx)
  runtime-profile [cpu|cuda13]             Select cuda13 once the Kokoro GPU env is qualified (LID uses GPU only with onnx + its own qualification)
  say <text>                                Speak a test sentence
  config path|show|reset                    Inspect or reset the settings file

Tone defaults to off. Blend weight can also change duration; it is not a speed control.
`;

const usage = (deps: CliDeps, message: string): number => { deps.err(message); return 2; };
const LEGACY_REMOVED = "Removed old plugin files (agentvoz, the OpenCode 1.x sidebar layout or copied loaders) and their cli.json/tui.json entries.";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function listVoices(deps: CliDeps): void {
  const config = deps.readConfig();
  for (const language of ["es", "en"] as const) {
    deps.out(language === "es" ? "Spanish" : "English");
    for (const v of KOKORO_VOICES.filter((x) => x.language === language)) {
      const mark = config.voices[language] === v.id ? "*" : " ";
      deps.out(` ${mark} ${v.id.padEnd(12)} ${v.label.padEnd(10)} ${v.gender}, ${v.accent}`);
    }
  }
  deps.out("(* = current)");
}

function check(label: string, level: "OK" | "WARN" | "FAIL" | "INFO", detail: string) {
  return { label, level, detail };
}

async function doctor(deps: CliDeps): Promise<number> {
  const home = appHome(deps.env);
  const platform = deps.platform ?? process.platform;
  const state = inspectInstall({ fs: deps.installFs, configDir: deps.configDir, repoRoot: deps.repoRoot });
  const kokoro = resolveKokoro(home, deps.env, deps.exists);
  const piper = resolvePiper(home, deps.env, deps.exists);
  const narration = await deps.narrationStatus?.(home) ?? { ready: false, code: "missing-managed-environment" };
  const results = [
    check("Platform", platform === "win32" ? "OK" : "FAIL", platform === "win32" ? "Windows" : `${platform} is not supported (Windows only)`),
    check("OpenCode config", deps.exists(deps.configDir) ? "OK" : "FAIL", deps.configDir),
    check("OpenCode plugin", state.registered ? "OK" : "FAIL", state.registered ? `registered in ${state.configFile} (server and sidebar)` : "not registered; run: open-vox install"),
    ...(state.legacy ? [check("Old install files", "WARN", "present; run: open-vox install")] : []),
    check("Kokoro engine", kokoro ? "OK" : "WARN", kokoro ? "ready" : "not set up; run: open-vox setup kokoro"),
    check("Contextual narration", narration.ready && kokoro ? "OK" : "WARN",
      narration.ready && kokoro ? "verified local assets/dependencies (not listening certification)" : `degraded: ${kokoro ? narration.code : "missing-kokoro-assets"}; dictionary/base fallback only; run: open-vox setup narration`),
    check("Piper engine", piper ? "OK" : "WARN", piper ? "ready" : "not set up (optional); run: open-vox setup piper"),
    check("Windows voices (SAPI)", platform === "win32" ? "OK" : "WARN", "built in, used as the last fallback"),
  ];
  if (deps.narrationOnnxStatus) {
    const onnx = await deps.narrationOnnxStatus(home);
    const label = "Contextual narration (ONNX)";
    results.splice(results.findIndex(r => r.label === "Contextual narration") + 1, 0,
      onnx.ready ? check(label, "OK", "verified local assets/dependencies (inactive backend, not selected; not listening certification)")
        : onnx.code === "missing-managed-environment" ? check(label, "INFO", "not provisioned (optional, inactive); run: open-vox setup narration-onnx --lid-source <dir>")
          : check(label, "WARN", `degraded: ${onnx.code}; inactive backend only; run: open-vox setup narration-onnx --lid-source <dir>`));
  }
  for (const r of results) deps.out(`${r.level.padEnd(4)} ${r.label}: ${r.detail}`);
  if (deps.gpuStatus) {
    // cuda13 needs only Kokoro; the LID uses its GPU env only when it is qualified (and onnx is selected).
    const gpu = deps.gpuStatus(home);
    const role = (s: GpuRoleStatus) => `${s.code} (dependencies ${s.ready ? "ready" : "unavailable"}, inference ${s.qualified ? "qualified" : "unqualified"}`;
    deps.out(`${gpu.kokoro.qualified ? "OK  " : "INFO"} CUDA13 profile: Kokoro ${role(gpu.kokoro)}); LID ${role(gpu.lid)}${gpu.lid.qualified ? "" : "; LID stays on CPU"}); requested ${deps.readConfig().runtimeProfile}`);
  }
  return results.some((r) => r.level === "FAIL") ? 1 : 0;
}

function status(deps: CliDeps): void {
  const config = deps.readConfig();
  const state = inspectInstall({ fs: deps.installFs, configDir: deps.configDir, repoRoot: deps.repoRoot });
  deps.out(`voices: es: ${config.voices.es}, en: ${config.voices.en}`);
  for (const language of ["es", "en"] as const) deps.out(`tone ${toneSetting(config, language)}`);
  deps.out(`speed: ${config.speed}`);
  deps.out(`engine: ${config.engine}`);
  deps.out(`narration language: ${config.narrationLanguage}`);
  deps.out(`narration backend: ${config.narrationBackend}`);
  deps.out(`runtime profile: ${config.runtimeProfile}`);
  deps.out(`plugin: ${state.registered ? `installed (${state.configFile})` : "not installed"}`);
  deps.out(`config file: ${deps.configPath}`);
}

function toneSetting(config: Config, language: "es" | "en"): string {
  return `${language}: ${config.toneVoice[language] || "off"} (weight ${config.toneWeight[language]})`;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      deps.out(HELP.trimEnd());
      return 0;

    case "voices":
      listVoices(deps);
      return 0;
    case "voice": {
      if (args.length === 0) {
        const c = deps.readConfig();
        deps.out(`es: ${c.voices.es}`);
        deps.out(`en: ${c.voices.en}`);
        return 0;
      }
      const forced = args.length >= 2 && (args[0] === "es" || args[0] === "en") ? (args[0] as "es" | "en") : undefined;
      const id = forced ? args[1]! : args[0]!;
      const found = KOKORO_VOICES.find((v) => v.id === id && (!forced || v.language === forced));
      if (!found) return usage(deps, `Unknown voice "${id}"${forced ? ` for ${forced}` : ""}. Run "open-vox voices" to list them.`);
      deps.writeConfig({ voices: { [found.language]: found.id } });
      deps.out(`${found.language === "es" ? "Spanish" : "English"} voice set to ${found.label} (${found.id}).`);
      return 0;
    }

    case "tone": {
      const USAGE = "Usage: open-vox tone [es|en] | tone es|en <donor> <0-1> | tone es|en off";
      const language = args[0];
      if (args.length === 0) {
        const config = deps.readConfig();
        for (const lang of ["es", "en"] as const) deps.out(toneSetting(config, lang));
        return 0;
      }
      if (language !== "es" && language !== "en") return usage(deps, USAGE);
      if (args.length === 1) { deps.out(toneSetting(deps.readConfig(), language)); return 0; }
      if (args.length === 2 && args[1] === "off") {
        deps.writeConfig({ toneVoice: { [language]: "" }, toneWeight: { [language]: 0 } });
        deps.out(`Tone for ${language} disabled.`);
        return 0;
      }
      const donor = args[1];
      const weight = args[2]?.trim() ? Number(args[2]) : NaN;
      if (args.length !== 3 || !donor || !validToneVoice(donor) || !validToneWeight(weight)) return usage(deps, USAGE);
      deps.writeConfig({ toneVoice: { [language]: donor }, toneWeight: { [language]: weight } });
      deps.out(`Tone for ${language} set to ${donor} (weight ${weight}).`);
      return 0;
    }

    case "speed": {
      const value = Number(args[0]);
      if (args[0] === undefined || !Number.isFinite(value) || value < MIN_SPEED || value > MAX_SPEED) {
        return usage(deps, `Speed must be a number between ${MIN_SPEED} and ${MAX_SPEED}.`);
      }
      deps.writeConfig({ speed: value });
      deps.out(`Speed set to ${value}.`);
      return 0;
    }
    case "language": {
      const language = args[0];
      if (args.length !== 1 || (language !== "es" && language !== "en")) return usage(deps, "Usage: open-vox language es|en");
      deps.writeConfig({ narrationLanguage: language });
      deps.out(`Narration language set to ${language}.`);
      return 0;
    }
    case "runtime-profile": {
      const profile = args[0];
      if (!args.length) { deps.out(`Runtime profile: ${deps.readConfig().runtimeProfile}.`); return 0; }
      if (args.length !== 1 || (profile !== "cpu" && profile !== "cuda13")) return usage(deps, "Usage: open-vox runtime-profile [cpu|cuda13]");
      // Same shared gate as the sidebar toggle: only the Kokoro GPU qualification is required.
      const refusal = runtimeProfileRefusal(profile, () => {
        if (!deps.gpuStatus) throw Error("GPU status unavailable");
        return deps.gpuStatus(appHome(deps.env)).kokoro;
      });
      if (refusal) {
        deps.err(`CUDA13 refused: ${refusal}. Settings were preserved.`);
        return 1;
      }
      deps.writeConfig({ runtimeProfile: profile });
      deps.out(`Runtime profile set to ${profile}.`);
      return 0;
    }
    case "narration-backend": {
      const backend = args[0];
      const USAGE = "Usage: open-vox narration-backend [torch|onnx]";
      if (args.length === 0) { deps.out(`Narration backend: ${deps.readConfig().narrationBackend}.`); return 0; }
      if (args.length !== 1 || (backend !== "torch" && backend !== "onnx")) return usage(deps, USAGE);
      if (backend === "onnx") {
        let ready = false;
        try { ready = (await deps.narrationOnnxStatus?.(appHome(deps.env)))?.ready === true; } catch { ready = false; }
        if (!ready) {
          deps.err("The ONNX backend is not ready, so the backend was not changed. Provision it first: open-vox setup narration-onnx --lid-source <dir>");
          return 1;
        }
      }
      deps.writeConfig({ narrationBackend: backend });
      deps.out(`Narration backend set to ${backend}.`);
      return 0;
    }
    case "engine": {
      const name = args[0] as EngineName | undefined;
      if (!name || !ENGINES.includes(name)) return usage(deps, `Engine must be one of: ${ENGINES.join(", ")}.`);
      deps.writeConfig({ engine: name });
      deps.out(`Engine set to ${name}.`);
      return 0;
    }

    case "say": {
      const text = args.join(" ").trim();
      if (!text) return usage(deps, 'Usage: open-vox say "text to speak"');
      await deps.say(text);
      return 0;
    }

    case "install": {
      const configDir = flag(args, "--config-dir") ?? deps.configDir;
      if (args.includes("--no-tui")) {
        return usage(deps, '--no-tui is no longer supported: one "plugins" entry loads both the server plugin and the sidebar block.');
      }
      try {
        const moved = deps.migrateHome();
        if (moved) deps.out(`Moved your data (settings, models, voices) from ${moved.from} to ${moved.to}.`);
      } catch (error) {
        deps.err(`Warning: could not move the old data folder: ${error instanceof Error ? error.message : String(error)}`);
      }
      let result: ReturnType<typeof install>;
      try {
        result = install({ fs: deps.installFs, configDir, repoRoot: deps.repoRoot });
      } catch (error) {
        deps.err(`Could not register the plugin: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
      if (result.removedLegacy) deps.out(LEGACY_REMOVED);
      // The registration succeeded; an old file that could not be deleted is only a warning (exit 0).
      for (const warning of result.warnings) deps.err(`Warning: ${warning}`);
      if (result.changed) {
        deps.out(`Registered ${result.entry} in ${result.configFile} "plugins" (server plugin and sidebar block).`);
        deps.out("OpenCode loads it from this checkout: keep it in place and its dependencies installed (bun install).");
      } else deps.out(`Already registered in ${result.configFile}.`);
      deps.out("Restart OpenCode to load the changes.");
      return 0;
    }
    case "uninstall": {
      const configDir = flag(args, "--config-dir") ?? deps.configDir;
      const result = uninstall({ fs: deps.installFs, configDir, repoRoot: deps.repoRoot });
      if (result.removedLegacy) deps.out(LEGACY_REMOVED);
      for (const warning of result.warnings) deps.err(`Warning: ${warning}`);
      const kept = "Your settings and downloaded voices were kept.";
      deps.out(result.removed.length > 0 ? `Removed the plugin from ${result.removed.join(" and ")}. ${kept}` : `open-vox was not registered in ${configDir}. ${kept}`);
      if (result.removed.length > 0 || result.removedLegacy) deps.out("Restart OpenCode to unload it.");
      return result.warnings.length > 0 ? 1 : 0;
    }

    case "setup": {
      const what = args[0];
      if (what === "narration-onnx") {
        const source = args[2];
        if (args.length !== 3 || args[1] !== "--lid-source" || !source?.trim() || source.startsWith("-")) {
          return usage(deps, "Usage: open-vox setup narration-onnx --lid-source <dir>");
        }
        await deps.setup(what, { lidSource: source });
        return 0;
      }
      const SETUP_USAGE = "Usage: open-vox setup kokoro|piper|narration|gpu [--kokoro-only]";
      if (what === "gpu" && args.length === 2 && args[1] === "--kokoro-only") {
        await deps.setup(what, { kokoroOnly: true });
        return 0;
      }
      if (args.length !== 1 || (what !== "kokoro" && what !== "piper" && what !== "narration" && what !== "gpu")) return usage(deps, SETUP_USAGE);
      await deps.setup(what);
      return 0;
    }

    case "doctor":
      return doctor(deps);
    case "status":
      status(deps);
      return 0;

    case "config": {
      const sub = args[0];
      if (sub === "path") { deps.out(deps.configPath); return 0; }
      if (sub === "show") { deps.out(JSON.stringify(deps.readConfig(), null, 2)); return 0; }
      if (sub === "reset") {
        deps.writeConfig(DEFAULT_CONFIG);
        deps.out("Settings reset to defaults.");
        return 0;
      }
      return usage(deps, "Usage: open-vox config path|show|reset");
    }

    default:
      return usage(deps, `Unknown command "${command}". Run "open-vox help".`);
  }
}

const nodeInstallFs: InstallFs = {
  read: (path) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } },
  write: (path, data) => { mkdirSync(win32.dirname(path), { recursive: true }); writeFileSync(path, data, "utf8"); },
  // Only called with the fixed open-vox legacy paths under the OpenCode config dir (files or the old TUI directory).
  remove: (path) => { rmSync(path, { force: true, recursive: true }); },
  exists: (path) => existsSync(path),
};

export async function main(argv: string[]): Promise<number> {
  const env = process.env;
  const repoRoot = win32.normalize(fileURLToPath(new URL("..", import.meta.url))).replace(/[\\/]+$/, "");
  const deps: CliDeps = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    readConfig: () => readConfig(),
    writeConfig: (patch) => Object.keys(patch).join() === "runtimeProfile" && patch.runtimeProfile
      ? writeRuntimeProfile(patch.runtimeProfile) : writeConfig(patch),
    configPath: configPath(env),
    installFs: nodeInstallFs,
    configDir: env.OPENCODE_CONFIG_DIR?.trim() || win32.join(homedir(), ".config", "opencode"),
    repoRoot,
    exists: (path) => existsSync(path),
    env,
    gpuStatus: inspectGpuProfile,
    narrationStatus: home => inspectNarration(home, {
      exists: existsSync, read: path => readFileSync(path, "utf8"), fingerprint: fileFingerprint,
      validateDirectory: assertLidDirectory,
      probe: (python, expectedVenv) => nodeNarrationRun(python, narrationProbeArgs(expectedVenv)),
    }),
    migrateHome: () => {
      const plan = legacyHomeMigration(env, existsSync);
      if (plan) renameSync(plan.from, plan.to);
      return plan;
    },
    say: async (text) => {
      const { speakOnce } = await import("./plugin");
      await speakOnce(text);
    },
    narrationOnnxStatus: home => inspectNarrationOnnx(home, {
      exists: existsSync, read: path => readFileSync(path, "utf8"), fingerprint: fileFingerprint,
      validateDirectory: assertOnnxLidStructure,
      probe: (python, expectedVenv) => nodeNarrationRun(python, onnxProbeArgs(expectedVenv)),
    }),
    setup: async (what, options) => {
      const setupDeps = {
        home: appHome(env), systemPython: envValue(env, "PYTHON") || "python",
        exists: (path: string) => existsSync(path), run: nodeRun, download: nodeDownload,
        log: (line: string) => console.log(line),
      };
      if (what === "gpu") {
        await nodeSetupGpu(setupDeps.home, setupDeps.systemPython, setupDeps.log, { kokoroOnly: options?.kokoroOnly === true });
      } else if (what === "narration-onnx") {
        await setupNarrationOnnx({ ...setupDeps, ...nodeNarrationOnnxFs, run: nodeNarrationRun, lidSource: options?.lidSource });
      } else if (what === "narration") await setupNarration({ ...setupDeps, ...nodeNarrationFs, run: nodeNarrationRun, download: nodeNarrationDownload });
      else await (what === "kokoro" ? setupKokoro(setupDeps) : setupPiper(setupDeps));
    },
  };
  try {
    return await runCli(argv, deps);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
