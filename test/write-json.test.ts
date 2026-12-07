import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeJson } from "../extensions/llm-wiki/lib/utils.js";

// writeJson must create missing parent directories (issue #303): #203 patched
// one call site (lint's gaps.json), but the helper itself still threw ENOENT
// whenever the target directory did not exist yet — reachable from any future
// caller on a fresh vault.
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpRoot(prefix: string): string {
  const dir = join(
    import.meta.dirname,
    "..",
    "tmp",
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  roots.push(dir);
  return dir;
}

it("creates missing parent directories before writing", () => {
  const root = tmpRoot("write-json");
  const file = join(root, "nested", "deeper", "state.json");
  expect(existsSync(file)).toBe(false);
  writeJson(file, { ok: true });
  expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ ok: true });
});

it("is a no-op mkdir when the parent already exists", () => {
  const root = tmpRoot("write-json-existing");
  const file = join(root, "state.json");
  writeJson(file, { n: 1 });
  writeJson(file, { n: 2 });
  expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ n: 2 });
});
