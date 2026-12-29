import { describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import { digest, gpuAssetPaths, gpuPackages, gpuPaths, GPU_LOCK_SHA256, inspectGpuProfile, inspectGpuRole, selectGpuPython, type GpuReadDeps } from "../src/gpu-runtime";
import { ONNX_MANIFEST } from "../src/narration-onnx-assets";
import { LID_MANIFEST, LID_MANIFEST_PATH, PN_PACKAGES, narrationPaths } from "../src/narration-assets";
import { resolveNarrationRuntime } from "../src/narration-runtime";
import { selectDirectKokoroPython } from "../src/kokoro-engine";

function fixture() {
  const home = "C:\\managed\\open-vox", files = new Map<string, string>(), stamps = new Map<string, { bytes: number; mtimeMs: number }>();
  const deps: GpuReadDeps = {
    exists: path => files.has(path), read: path => { if (!files.has(path)) throw Error(); return files.get(path)!; },
    assertPath: () => {}, stamp: path => { if (!stamps.has(path)) throw Error(); return stamps.get(path)!; },
  };
  for (const role of ["lid", "kokoro"] as const) {
    const p = gpuPaths(home, role);
    files.set(p.venv, ""); files.set(p.python, "");
    const states = Object.fromEntries(Object.keys(gpuPackages(role)).map((_, i) => [`Lib/pkg${i}/METADATA`, { bytes: 100, mtimeMs: 42 }]));
    states["Scripts/python.exe"] = { bytes: 100, mtimeMs: 42 };
    for (const [relative, stamp] of Object.entries(states)) stamps.set(win32.join(p.venv, ...relative.split("/")), stamp);
    const identity = { schemaVersion: 1, profile: "cuda13", role, root: p.venv, python: p.python,
      pythonVersion: "3.13.15", lockSha256: GPU_LOCK_SHA256, packages: gpuPackages(role), files: states };
    Object.assign(identity, { basePrefix: "C:\\Python313", executableSha256: "a".repeat(64) });
    files.set(p.marker, JSON.stringify(identity));
    const assets = Object.fromEntries(Object.entries(gpuAssetPaths(home, role)).map(([name, path]) => {
      const pin = ONNX_MANIFEST.files.find(f => f.filename === name);
      const stamp = { bytes: pin?.bytes ?? 100, mtimeMs: 42 };
      stamps.set(path, stamp);
      return [name, { ...stamp, sha256: pin?.sha256 ?? "a".repeat(64) }];
    }));
    const models: Record<string, unknown> = {};
    for (const model of role === "lid" ? ["lid", "kokoro"] : ["kokoro"]) {
      const evidence = JSON.stringify([{ cat: "Node", provider: "CUDAExecutionProvider", op: "MatMul", count: 1 }]);
      files.set(win32.join(p.venv, `${model}-cuda-evidence.json`), evidence);
      models[model] = { cudaComputeNodes: 1, cpuNodes: 0, sha256: digest(evidence), sourceProfileSha256: "a".repeat(64) };
    }
    files.set(p.qualification, JSON.stringify({ schemaVersion: 1, qualified: true, identity,
      dependenciesSha256: digest(files.get(p.marker)!), assets, models, cpuSanity: true }));
  }
  return { home, files, stamps, deps };
}

/** Only `setup gpu --kokoro-only` + Kokoro qualification: no LID GPU env at all. */
function kokoroOnly() {
  const h = fixture(), lid = gpuPaths(h.home, "lid").venv;
  for (const path of [...h.files.keys()]) if (path === lid || path.startsWith(lid + "\\")) h.files.delete(path);
  for (const path of [...h.stamps.keys()]) if (path.startsWith(lid + "\\")) h.stamps.delete(path);
  // No ONNX LID source assets either (they are not part of the Kokoro role).
  for (const [name, path] of Object.entries(gpuAssetPaths(h.home, "lid"))) if (name !== "kokoro" && name !== "voices") h.stamps.delete(path);
  return h;
}

describe("coherent GPU profiles", () => {
  test("default CPU does not read GPU state; qualified profile selects both new interpreters", () => {
    const h = fixture();
    expect(selectGpuPython(h.home, "lid", undefined, { ...h.deps, read: () => { throw Error("must not read"); } })).toBeUndefined();
    const both = { ready: true, qualified: true, code: "qualified-cuda13" };
    expect(inspectGpuProfile(h.home, h.deps)).toEqual({ ...both, lid: both, kokoro: both });
    for (const role of ["lid", "kokoro"] as const) expect(selectGpuPython(h.home, role, "cuda13", h.deps)).toBe(gpuPaths(h.home, role).python);
    const tuple = resolveNarrationRuntime({ root: h.home, backend: "onnx", profile: "cuda13", gpuDeps: h.deps, fallbackPython: "cpu", exists: () => false });
    expect(tuple.backend).toBe("onnx"); expect(tuple.python).toBe(gpuPaths(h.home, "lid").python);
    expect(tuple.lidDirectory).toContain("a322d9809cd3");
  });
  test("dependencies-ready is not qualification; each role is selected only by its own qualification", () => {
    for (const role of ["lid", "kokoro"] as const) {
      const h = fixture(); h.files.delete(gpuPaths(h.home, role).qualification);
      const other = role === "lid" ? "kokoro" : "lid";
      // The aggregate (both environments) keeps its V1 meaning.
      expect(inspectGpuProfile(h.home, h.deps)).toMatchObject({ ready: true, qualified: false, code: "gpu-profile-unqualified",
        [role]: { ready: true, qualified: false, code: "gpu-profile-unqualified" }, [other]: { ready: true, qualified: true, code: "qualified-cuda13" } });
      expect(selectGpuPython(h.home, role, "cuda13", h.deps)).toBeUndefined();
      expect(selectGpuPython(h.home, other, "cuda13", h.deps)).toBe(gpuPaths(h.home, other).python);
    }
  });
  test("Kokoro-only provisioning: Kokoro qualified, LID absent, aggregate unavailable", () => {
    const h = kokoroOnly();
    const unavailable = { ready: false, qualified: false, code: "gpu-dependencies-unavailable" };
    expect(inspectGpuRole(h.home, "kokoro", h.deps)).toEqual({ ready: true, qualified: true, code: "qualified-cuda13" });
    expect(inspectGpuRole(h.home, "lid", h.deps)).toEqual(unavailable);
    expect(inspectGpuProfile(h.home, h.deps)).toEqual({ ...unavailable, lid: unavailable, kokoro: { ready: true, qualified: true, code: "qualified-cuda13" } });
    expect(selectGpuPython(h.home, "kokoro", "cuda13", h.deps)).toBe(gpuPaths(h.home, "kokoro").python);
    expect(selectGpuPython(h.home, "lid", "cuda13", h.deps)).toBeUndefined();
    expect(selectGpuPython(h.home, "kokoro", "cpu", h.deps)).toBeUndefined();
  });
  test("mixed pins, foreign identity, malformed records and redirected paths fail closed", () => {
    for (const change of [
      (q: any) => { q.profile = "cpu"; }, (q: any) => { q.packages.onnxruntime = "1.31.0"; },
      (q: any) => { q.python = "C:\\foreign\\python.exe"; }, (q: any) => { q.lockSha256 = "b".repeat(64); },
      (q: any) => { q.files["../foreign"] = { bytes: 1, mtimeMs: 1 }; },
    ]) {
      const h = fixture(), path = gpuPaths(h.home, "lid").marker;
      const q = JSON.parse(h.files.get(path)!); change(q); h.files.set(path, JSON.stringify(q));
      expect(inspectGpuProfile(h.home, h.deps).ready).toBe(false);
    }
    const h = fixture(); h.deps.assertPath = () => { throw Error("junction"); };
    expect(inspectGpuProfile(h.home, h.deps).qualified).toBe(false);
  });
  test("stale assets, changed native package files and provider-only evidence invalidate qualification", () => {
    for (const change of [
      (h: ReturnType<typeof fixture>) => { h.stamps.set(gpuAssetPaths(h.home, "lid").kokoro!, { bytes: 101, mtimeMs: 42 }); },
      (h: ReturnType<typeof fixture>) => { h.stamps.delete(win32.join(gpuPaths(h.home, "lid").venv, "Lib", "pkg0", "METADATA")); },
      (h: ReturnType<typeof fixture>) => { h.files.set(win32.join(gpuPaths(h.home, "lid").venv, "lid-cuda-evidence.json"), "[]"); },
      (h: ReturnType<typeof fixture>) => { const p = gpuPaths(h.home, "kokoro").qualification; const q = JSON.parse(h.files.get(p)!); q.qualified = false; h.files.set(p, JSON.stringify(q)); },
    ]) {
      const h = fixture(); change(h); expect(inspectGpuProfile(h.home, h.deps).qualified).toBe(false);
    }
  });
  test("unqualified LID GPU keeps the ONNX LID off the GPU and emits a bounded reason", () => {
    const h = fixture(), codes: string[] = [];
    h.files.delete(gpuPaths(h.home, "lid").qualification);
    h.files.delete(gpuPaths(h.home, "kokoro").qualification);
    const options = { root: h.home, profile: "cuda13" as const, gpuDeps: h.deps, fallbackPython: "cpu", exists: () => false, onDiagnostic: (c: string) => codes.push(c) };
    expect(resolveNarrationRuntime({ ...options, backend: "onnx" }).python).toBe("cpu");
    expect(codes).toContain("gpu-profile-unavailable");
    codes.length = 0;
    expect(resolveNarrationRuntime({ ...options, backend: "torch" }).python).toBe("cpu");
    expect(codes).toEqual(["gpu-profile-unavailable"]);
  });
  test("cuda13 + torch backend: planned runs use the Kokoro GPU env when no torch LID env would be lost", () => {
    const h = kokoroOnly(), codes: string[] = [];
    const runtime = resolveNarrationRuntime({ root: h.home, backend: "torch", profile: "cuda13", gpuDeps: h.deps,
      fallbackPython: "C:\\managed\\open-vox\\kokoro-venv\\Scripts\\python.exe", exists: () => false, onDiagnostic: c => codes.push(c) });
    expect(runtime).toEqual({ backend: "torch", python: gpuPaths(h.home, "kokoro").python, lidManifest: LID_MANIFEST_PATH });
    expect(codes).toEqual([]);
    // cpu profile never reads GPU state and keeps the V1 CPU tuple.
    const cpu = resolveNarrationRuntime({ root: h.home, backend: "torch", profile: "cpu", gpuDeps: { ...h.deps, read: () => { throw Error("must not read"); } },
      fallbackPython: "fallback", exists: () => false, onDiagnostic: c => codes.push(c) });
    expect(cpu).toEqual({ backend: "torch", python: "fallback", lidManifest: LID_MANIFEST_PATH });
    expect(codes).toEqual([]);
  });
  test("cuda13 + ready torch LID env: plan keeps CPU LID and selects Kokoro GPU separately", () => {
    const h = kokoroOnly(), codes: string[] = [];
    const torch = narrationPaths(h.home);
    const marker = JSON.stringify({ schemaVersion: 1, revision: LID_MANIFEST.revision, packages: PN_PACKAGES, provenance: "managed-environment-v1" });
    const runtime = resolveNarrationRuntime({ root: h.home, backend: "torch", profile: "cuda13", gpuDeps: h.deps, fallbackPython: "fallback",
      exists: p => p === torch.python || p === torch.marker, read: () => marker, onDiagnostic: c => codes.push(c) });
    expect(runtime).toEqual({ backend: "torch", python: torch.python, kokoroPython: gpuPaths(h.home, "kokoro").python, lidManifest: LID_MANIFEST_PATH });
    expect(codes).toEqual([]);
  });
  test("direct Kokoro uses its GPU env under cuda13 whenever Kokoro is qualified, independent of the LID", () => {
    const h = kokoroOnly(), codes: string[] = [];
    expect(selectDirectKokoroPython(h.home, "cuda13", c => codes.push(c), h.deps)).toBe(gpuPaths(h.home, "kokoro").python);
    expect(codes).toEqual([]);
    expect(selectDirectKokoroPython(h.home, "cpu", c => codes.push(c), { ...h.deps, read: () => { throw Error("must not read"); } })).toBeUndefined();
    expect(codes).toEqual([]);
    const full = fixture();
    expect(selectDirectKokoroPython(full.home, "cuda13", c => codes.push(c), full.deps)).toBe(gpuPaths(full.home, "kokoro").python);
    full.files.delete(gpuPaths(full.home, "kokoro").qualification);
    expect(selectDirectKokoroPython(full.home, "cuda13", c => codes.push(c), full.deps)).toBeUndefined();
    expect(codes).toEqual(["gpu-profile-unavailable"]);
  });
  test("fully qualified onnx + both GPU envs keeps the V1 tuple without diagnostics", () => {
    const h = fixture(), codes: string[] = [];
    const runtime = resolveNarrationRuntime({ root: h.home, backend: "onnx", profile: "cuda13", gpuDeps: h.deps, fallbackPython: "cpu", exists: () => false, onDiagnostic: c => codes.push(c) });
    expect(runtime.python).toBe(gpuPaths(h.home, "lid").python); expect(runtime.backend).toBe("onnx");
    expect(codes).toEqual([]);
  });
});
