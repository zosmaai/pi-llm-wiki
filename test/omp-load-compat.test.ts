import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Issue #369: under oh-my-pi (omp) a static top-level import of
 * `@earendil-works/pi-tui` from any module reachable from index.ts took down
 * the WHOLE extension at load time — all 14+ wiki tools were lost, not just
 * the three interactive slash commands. The fix routes the TUI package
 * through lib/commands-ui.ts, which resolves it lazily (dynamic import)
 * inside async command handlers and degrades gracefully on hosts that do not
 * provide it.
 *
 * This test pins the contract at the source level:
 *   1. No file under extensions/llm-wiki may contain a runtime static import
 *      of a pi-tui specifier. Type-only imports are erased at compile time,
 *      so `import type ... from "…/pi-tui"` is allowed anywhere.
 *   2. The facade is the only loader: it references the canonical specifier
 *      inside a lazy dynamic import, never at module top level.
 */

const EXT_ROOT = join(import.meta.dirname, "..", "extensions", "llm-wiki");
const FACADE_REL = "lib/commands-ui.ts";

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

// `import … from "<pi-tui specifier>"` where the clause is not `import type`
// — i.e. a runtime import that survives compilation. `import { type X }`
// mixed clauses also match; if one is ever legitimately needed, write it as
// `import type { X }` instead so this guard stays honest.
const STATIC_RUNTIME_PI_TUI_IMPORT =
  /import\s+(?!type\b)[^;"']*?\bfrom\s*["'](?:@earendil-works|@mariozechner)\/pi-tui["']/g;

describe("omp load compatibility (issue #369)", () => {
  it("no runtime static pi-tui imports outside the lazy facade", () => {
    const offenders: string[] = [];
    for (const file of collectTsFiles(EXT_ROOT)) {
      const rel = file.slice(EXT_ROOT.length + 1);
      if (rel === FACADE_REL) continue;
      const src = readFileSync(file, "utf-8");
      if (STATIC_RUNTIME_PI_TUI_IMPORT.test(src)) offenders.push(rel);
    }
    expect(offenders, "pi-tui must be imported lazily via lib/commands-ui.ts (issue #369)").toEqual(
      [],
    );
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
