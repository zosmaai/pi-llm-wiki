/**
 * Stale metadata detection — issue #339.
 *
 * Recall reads meta/registry.json, which pi-llm-wiki rebuilds only after its
 * own writes. Pages that change on disk any other way (git pull from another
 * machine, Obsidian hand edits) must become visible via the session_start /
 * before_agent_start mtime check in extension.ts. These tests pin the
 * detection contract (cheap, mtime-only, never throws), the rebuild trigger,
 * and the write-ordering invariant in metadata.ts that keeps the check a
 * no-op after our own rebuilds.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import extension from "../extensions/llm-wiki/index.js";
import { rebuildMetadata } from "../extensions/llm-wiki/lib/metadata.js";
import { drainBackgroundTasks } from "../extensions/llm-wiki/lib/runtime.js";
import { detectStaleMetadata, rebuildIfStale } from "../extensions/llm-wiki/lib/staleness.js";
import {
  ensureVaultStructure,
  getVaultPaths,
  type VaultPaths,
} from "../extensions/llm-wiki/lib/utils.js";

const vaultRoots: string[] = [];
const harnessPis: ExtensionAPI[] = [];
afterEach(async () => {
  // session_start fires a fire-and-forget QMD index recovery (runtime.launchTask)
  // that can still be writing into the temp vault when this cleanup runs. Drain
  // every background task first — the retry-only approach lost the race under
  // CI load (ENOTEMPTY on meta/qmd, release run 47964961557) — then remove with
  // retries as a belt for any other late write.
  for (const pi of harnessPis.splice(0)) await drainBackgroundTasks(pi);
  for (const root of vaultRoots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function tempRoot(prefix: string): string {
  const root = join(import.meta.dirname, "..", "tmp", `${prefix}-${Date.now()}-${Math.random()}`);
  vaultRoots.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

function createVault(config: Record<string, unknown> = {}): VaultPaths {
  const root = tempRoot("staleness");
  const paths = getVaultPaths(root);
  ensureVaultStructure(paths);
  writeFileSync(join(paths.dotWiki, "config.json"), `${JSON.stringify(config)}\n`);
  writeFileSync(join(paths.meta, "events.jsonl"), "");
  return paths;
}

function writePage(paths: VaultPaths, relId: string, title: string): string {
  const full = join(paths.wiki, `${relId}.md`);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, `---\ntype: concept\ntitle: ${title}\n---\n\nBody of ${title}.\n`, "utf8");
  return full;
}

/** Force `path`'s mtime to `deltaMs` after `anchor`'s — deterministic ordering
 * regardless of filesystem timestamp granularity. */
function setMtimeAfter(path: string, anchor: string, deltaMs: number): void {
  const when = new Date(statSync(anchor).mtimeMs + deltaMs);
  utimesSync(path, when, when);
}

function setMtimeBefore(path: string, anchor: string, deltaMs: number): void {
  const when = new Date(statSync(anchor).mtimeMs - deltaMs);
  utimesSync(path, when, when);
}

function registryPages(paths: VaultPaths): Record<string, unknown> {
  const registry = JSON.parse(readFileSync(join(paths.meta, "registry.json"), "utf8")) as {
    pages: Record<string, unknown>;
  };
  return registry.pages;
}

/**
 * Full-extension harness (same shape as okf-integration.test.ts): registers
 * the real extension against a fake pi, then emits hooks with cwd + WIKI_HOME
 * pinned to the temp vault.
 */
function extensionHarness(root: string) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    sendMessage: () => {},
  } as unknown as ExtensionAPI;
  harnessPis.push(pi);

  const registerCwd = process.cwd();
  const registerHome = process.env.WIKI_HOME;
  process.chdir(root);
  process.env.WIKI_HOME = root;
  try {
    extension(pi);
  } finally {
    process.chdir(registerCwd);
    if (registerHome === undefined) Reflect.deleteProperty(process.env, "WIKI_HOME");
    else process.env.WIKI_HOME = registerHome;
  }

  async function atRoot<T>(work: () => Promise<T>): Promise<T> {
    const priorCwd = process.cwd();
    const priorHome = process.env.WIKI_HOME;
    process.chdir(root);
    process.env.WIKI_HOME = root;
    try {
      return await work();
    } finally {
      process.chdir(priorCwd);
      if (priorHome === undefined) Reflect.deleteProperty(process.env, "WIKI_HOME");
      else process.env.WIKI_HOME = priorHome;
    }
  }

  return {
    emit: (name: string, event: unknown = {}, ctx: unknown = {}) =>
      atRoot(async () => {
        const results: unknown[] = [];
        for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
        return results;
      }),
  };
}

function sessionCtx(root: string, statuses: string[]) {
  return {
    cwd: root,
    hasUI: true,
    ui: { setStatus: (_key: string, value: string) => statuses.push(value) },
    model: { id: "test" },
  };
}

describe("detectStaleMetadata (#339)", () => {
  it("flags a page written after the registry build as stale", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    const external = writePage(paths, "concepts/external", "External");
    setMtimeAfter(external, join(paths.meta, "registry.json"), 5_000);

    const status = detectStaleMetadata(paths);
    expect(status.stale).toBe(true);
    expect(status.reason).toBe("pages-newer");
  });

  it("treats a registry newer than every page as fresh", () => {
    const paths = createVault();
    const alpha = writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // Pin the page clearly in the registry's past.
    setMtimeBefore(alpha, join(paths.meta, "registry.json"), 10_000);

    const status = detectStaleMetadata(paths);
    expect(status.stale).toBe(false);
    expect(status.reason).toBe("fresh");
  });

  it("treats a missing registry as stale", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);
    rmSync(join(paths.meta, "registry.json"));

    const status = detectStaleMetadata(paths);
    expect(status.stale).toBe(true);
    expect(status.reason).toBe("missing-registry");
  });

  it("never throws when the wiki tree is unreadable (wiki/ replaced by a file)", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    rmSync(paths.wiki, { recursive: true, force: true });
    writeFileSync(paths.wiki, "not a directory");

    // Degrades to "fresh" (no rebuild) instead of throwing.
    expect(detectStaleMetadata(paths).stale).toBe(false);
    expect(() => rebuildIfStale(paths)).not.toThrow();
  });

  it("stays fresh after an OKF rebuild: registry is written after generated wiki projections", () => {
    const paths = createVault({ knowledge_format: "okf-0.2" });
    writePage(paths, "concepts/welcome", "Welcome");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // OKF mode generates wiki/index.md + wiki/log.md under the scanned tree.
    expect(existsSync(join(paths.wiki, "index.md"))).toBe(true);
    // Because registry.json is written LAST, those generated files can never
    // out-mtime it — otherwise every session start would rebuild forever.
    expect(detectStaleMetadata(paths).stale).toBe(false);
  });
});

describe("rebuildIfStale (#339)", () => {
  it("rebuilds and indexes a page added on disk after the registry build", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);
    expect(registryPages(paths)["concepts/external"]).toBeUndefined();

    // Simulate `git pull` / Obsidian: a page appears without the extension.
    const external = writePage(paths, "concepts/external", "External");
    setMtimeAfter(external, join(paths.meta, "registry.json"), 5_000);

    const result = rebuildIfStale(paths);
    expect(result.status.stale).toBe(true);
    expect(result.projection?.ok).toBe(true);
    expect(registryPages(paths)["concepts/external"]).toBeDefined();
  });

  it("is a no-op when the registry is fresh", () => {
    const paths = createVault();
    const alpha = writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);
    setMtimeBefore(alpha, join(paths.meta, "registry.json"), 10_000);
    const registryPath = join(paths.meta, "registry.json");
    const before = readFileSync(registryPath, "utf8");

    const result = rebuildIfStale(paths);
    expect(result.status.stale).toBe(false);
    expect(result.projection).toBeUndefined();
    // The registry was not touched.
    expect(readFileSync(registryPath, "utf8")).toBe(before);
  });

  it("rebuilds a missing registry", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);
    rmSync(join(paths.meta, "registry.json"));

    const result = rebuildIfStale(paths);
    expect(result.status.reason).toBe("missing-registry");
    expect(result.projection?.ok).toBe(true);
    expect(existsSync(join(paths.meta, "registry.json"))).toBe(true);
    expect(registryPages(paths)["concepts/alpha"]).toBeDefined();
  });

  it("never throws when the rebuild itself fails", () => {
    const paths = createVault();
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // Pathological state: registry.json became a directory with an old mtime,
    // so detection flags stale but the final atomic rename cannot succeed.
    const registry = join(paths.meta, "registry.json");
    rmSync(registry);
    mkdirSync(registry);
    setMtimeBefore(registry, join(paths.wiki, "concepts", "alpha.md"), 60_000);

    const result = rebuildIfStale(paths);
    expect(result.status.stale).toBe(true);
    expect(result.projection).toBeUndefined();
    expect(result.error).toBeTruthy();
  });
});

describe("session_start external-change recovery (#339)", () => {
  it("rebuilds metadata when pages changed on disk before the session", async () => {
    const root = tempRoot("staleness-session");
    const paths = getVaultPaths(root);
    ensureVaultStructure(paths);
    writeFileSync(join(paths.dotWiki, "config.json"), "{}\n");
    writeFileSync(join(paths.meta, "events.jsonl"), "");
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // Simulate `git pull` landing a new page from another machine.
    const external = writePage(paths, "concepts/external", "External");
    setMtimeAfter(external, join(paths.meta, "registry.json"), 5_000);

    const harness = extensionHarness(root);
    const statuses: string[] = [];
    await harness.emit("session_start", {}, sessionCtx(root, statuses));

    expect(registryPages(paths)["concepts/external"]).toBeDefined();
    expect(statuses.some((status) => status.includes("metadata rebuilt"))).toBe(true);
  });

  it("does not rebuild (or notify) when nothing changed on disk", async () => {
    const root = tempRoot("staleness-session");
    const paths = getVaultPaths(root);
    ensureVaultStructure(paths);
    writeFileSync(join(paths.dotWiki, "config.json"), "{}\n");
    writeFileSync(join(paths.meta, "events.jsonl"), "");
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    const harness = extensionHarness(root);
    const statuses: string[] = [];
    await harness.emit("session_start", {}, sessionCtx(root, statuses));

    expect(statuses.some((status) => status.includes("metadata rebuilt"))).toBe(false);
    // The wiki-active badge still shows: session start completed normally.
    expect(statuses.some((status) => status.includes("LLM Wiki"))).toBe(true);
  });

  it("survives a failing staleness check without breaking session start", async () => {
    const root = tempRoot("staleness-session");
    const paths = getVaultPaths(root);
    ensureVaultStructure(paths);
    writeFileSync(join(paths.dotWiki, "config.json"), "{}\n");
    writeFileSync(join(paths.meta, "events.jsonl"), "");
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // registry.json became a directory with an old mtime: detection flags
    // stale, the rebuild fails on the final rename. Session start must live.
    const registry = join(paths.meta, "registry.json");
    rmSync(registry);
    mkdirSync(registry);
    setMtimeBefore(registry, join(paths.wiki, "concepts", "alpha.md"), 60_000);

    const harness = extensionHarness(root);
    const statuses: string[] = [];
    await harness.emit("session_start", {}, sessionCtx(root, statuses));

    expect(statuses.some((status) => status.includes("LLM Wiki"))).toBe(true);
    expect(statuses.some((status) => status.includes("metadata rebuilt"))).toBe(false);
  });
});

describe("before_agent_start external-change recovery (#339)", () => {
  it("rebuilds mid-session external changes before the same turn's recall runs", async () => {
    const root = tempRoot("staleness-agent-start");
    const paths = getVaultPaths(root);
    ensureVaultStructure(paths);
    writeFileSync(join(paths.dotWiki, "config.json"), "{}\n");
    writeFileSync(join(paths.meta, "events.jsonl"), "");
    writePage(paths, "concepts/alpha", "Alpha");
    expect(rebuildMetadata(paths).ok).toBe(true);

    // Mid-session `git pull`: a new page lands after the registry build.
    const external = writePage(paths, "concepts/external", "Zephyr External Concept");
    setMtimeAfter(external, join(paths.meta, "registry.json"), 5_000);

    const harness = extensionHarness(root);
    const results = await harness.emit(
      "before_agent_start",
      { prompt: "Zephyr External Concept", systemPrompt: "base" },
      { cwd: root, hasUI: false, model: { id: "test" } },
    );

    // The registry now indexes the pulled page...
    expect(registryPages(paths)["concepts/external"]).toBeDefined();
    // ...and the same turn's auto-recall could see it (injection fired).
    expect(JSON.stringify(results)).toContain("Zephyr");
  });
});
