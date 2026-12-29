import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// `bun run typecheck` (tsc --noEmit) must cover the V1 sidebar with real types.
test("the V1 sidebar is not excluded from type checking", () => {
  const source = readFileSync(new URL("../tui/open-vox.tsx", import.meta.url), "utf8");
  expect(source).not.toContain("@ts-nocheck");
  const tsconfig = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8")) as {
    include?: string[];
  };
  expect(tsconfig.include).toContain("tui/**/*.tsx");
});
