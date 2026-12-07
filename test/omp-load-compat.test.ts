import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Issue #369 (fixed by #370, superseded by #361): under oh-my-pi (omp) a
 * runtime import of upstream `@earendil-works/pi-tui` took down the WHOLE
 * extension at load time — all wiki tools were lost, not just the interactive
 * commands. omp 19 rejects those imports anywhere in an extension's runtime
 * graph.
 *
 * The extension now has per-host entries: `index.ts` for pi (which always
 * ships pi-tui and may import it statically) and `omp.ts` for omp, which must
 * stay free of upstream pi-tui so the extension loads under omp 19. The
 * contract is therefore per-entry, not per-tree:
 *
 *   1. Nothing reachable from `omp.ts` may contain a runtime static import of
 *      a pi-tui specifier. Type-only imports are erased at compile time, so
 *      `import type ... from "…/pi-tui"` is allowed anywhere.
 *   2. The lazy facade `lib/commands-ui.ts` (kept for the pi-side command
 *      tests) still resolves pi-tui through a dynamic import, never at module
 *      top level.
 */

const EXT_ROOT = join(import.meta.dirname, "..", "extensions", "llm-wiki");
const OMP_ENTRY = "omp.ts";
const FACADE_REL = "lib/commands-ui.ts";

// `import … from "<pi-tui specifier>"` where the clause is not `import type`
// — i.e. a runtime import that survives compilation. `import { type X }`
// mixed clauses also match; if one is ever legitimately needed, write it as
// `import type { X }` instead so this guard stays honest.
const STATIC_RUNTIME_PI_TUI_IMPORT =
  /import\s+(?!type\b)[^;"']*?\bfrom\s*["'](?:@earendil-works|@mariozechner)\/pi-tui["']/g;

/** Resolve a relative import specifier to a repo-relative .ts file, or undefined. */
function resolveImport(fromRel: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(dirname(join(EXT_ROOT, fromRel)), spec);
  // ESM+TS sources here use .js specifiers that map onto .ts files.
  const candidates = [base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate.slice(EXT_ROOT.length + 1);
  }
  return undefined;
}

/** BFS the relative-import graph starting at the OMP entry. */
function ompEntryGraph(): string[] {
  const seen = new Set<string>();
  const queue: string[] = [OMP_ENTRY];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    if (seen.has(rel)) continue;
    const full = join(EXT_ROOT, rel);
    if (!existsSync(full)) continue;
    seen.add(rel);
    const src = readFileSync(full, "utf-8");
    for (const match of src.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
      const target = resolveImport(rel, match[1] as string);
      if (target) queue.push(target);
    }
  }
  return [...seen];
}

describe("omp load compatibility (issue #369, #361)", () => {
  it("the omp entry graph is free of runtime static pi-tui imports", () => {
    const graph = ompEntryGraph();
    // Sanity: the BFS actually walked the entry and its core modules.
    expect(graph).toContain(OMP_ENTRY);
    expect(graph.length).toBeGreaterThan(3);
    const offenders: string[] = [];
    for (const rel of graph) {
      const src = readFileSync(join(EXT_ROOT, rel), "utf-8");
      if (STATIC_RUNTIME_PI_TUI_IMPORT.test(src)) offenders.push(rel);
    }
    expect(
      offenders,
      "the omp entry (omp.ts) and its import graph must not statically import pi-tui (issue #369)",
    ).toEqual([]);
  });

  it("the facade resolves pi-tui lazily, not at module top level", () => {
    const facade = readFileSync(join(EXT_ROOT, FACADE_REL), "utf-8");
    // The canonical specifier must appear inside the file (lazy import list)…
    expect(facade).toContain("@earendil-works/pi-tui");
    // …and nowhere as a static runtime import.
    expect(STATIC_RUNTIME_PI_TUI_IMPORT.test(facade)).toBe(false);
    // Loading must go through a dynamic import().
    expect(facade).toMatch(/import\s*\(/);
  });
});
