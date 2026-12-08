import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseKnowledgeDocument } from "../extensions/llm-wiki/lib/knowledge-document.js";
import { runWikiLint } from "../extensions/llm-wiki/lib/lint.js";
import {
  checkTopicMapDrift,
  discoverTopicMapPage,
  generateTopicMap,
  loadMapPlan,
  mapPlanPath,
  reportTopicMap,
  syncTopicMapAfterIngest,
} from "../extensions/llm-wiki/lib/topic-map.js";
import { ensureVaultStructure, getVaultPaths } from "../extensions/llm-wiki/lib/utils.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeVault(): ReturnType<typeof getVaultPaths> {
  const root = mkdtempSync(join(tmpdir(), "llm-wiki-topics-"));
  roots.push(root);
  const paths = getVaultPaths(root);
  ensureVaultStructure(paths);
  // lint + writable-vault checks require a config.
  writeFileSync(join(paths.dotWiki, "config.json"), JSON.stringify({ name: "Topics test" }));
  return paths;
}

function writeRegistry(
  paths: ReturnType<typeof getVaultPaths>,
  pages: Record<string, { type: string; title: string }>,
): void {
  writeFileSync(
    join(paths.meta, "registry.json"),
    JSON.stringify({
      version: "1.0",
      last_updated: new Date().toISOString(),
      pages,
    }),
    "utf-8",
  );
}

const THREE_PAGES = {
  "concepts/a": { type: "concept", title: "Alpha" },
  "concepts/b": { type: "concept", title: "Beta" },
  "entities/c": { type: "entity", title: "Gamma" },
};

function writeHandwrittenMap(paths: ReturnType<typeof getVaultPaths>): void {
  writeFileSync(
    join(paths.wiki, "syntheses", "topic-map.md"),
    [
      "---",
      "type: synthesis",
      "title: Topic Map",
      "tags: [custom, keep]",
      "---",
      "",
      "## Summary",
      "",
      "| # | Topic | Subtopic | What is inside | Pages |",
      "|---|---|---|---|---|",
      "| 1 | **Alpha** | 1.1 Sub | stuff | 1 |",
      "",
      "## Alpha",
      "",
      "### 1.1 Sub",
      "",
      "- [[concepts/a]]",
      "",
    ].join("\n"),
    "utf-8",
  );
}

// ── discovery + reporting ────────────────────────────────

describe("wiki_topics reporting", () => {
  it("reports no map found with creation instructions", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const report = reportTopicMap(paths);
    expect(report.text).toContain("No topic map found");
    expect(report.text).toContain("wiki_topics_generate");
    expect(report.text).toContain("Pages in registry: 3");
    expect(report.mapPage).toBeUndefined();
  });

  it("reports registry count vs links on the map (all placed)", () => {
    const paths = makeVault();
    writeRegistry(paths, {
      "concepts/a": { type: "concept", title: "Alpha" },
      "concepts/b": { type: "concept", title: "Beta" },
    });
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      [
        "---",
        "type: synthesis",
        "title: Topic Map",
        "---",
        "",
        "## Summary",
        "",
        "| # | Topic | Subtopic | What is inside | Pages |",
        "|---|---|---|---|---|",
        "| 1 | **Alpha** | 1.1 Sub | stuff | 2 |",
        "",
        "## Alpha",
        "",
        "### 1.1 Sub",
        "",
        "- [[concepts/a]]",
        "- [[concepts/b]]",
        "",
      ].join("\n"),
      "utf-8",
    );
    const report = reportTopicMap(paths);
    expect(report.text).toContain("Pages in registry: 2; links on map: 2; unplaced: 0");
    expect(report.text).toContain("Summary table: 1 row(s); Pages column sums to 2");
    expect(report.unplacedCount).toBe(0);
  });

  it("lists unplaced pages and excludes the map page itself from the count", () => {
    const paths = makeVault();
    writeRegistry(paths, {
      ...THREE_PAGES,
      // The map page is also a registry page: it must not count as unplaced.
      "syntheses/topic-map": { type: "synthesis", title: "Topic Map" },
    });
    writeHandwrittenMap(paths);
    const report = reportTopicMap(paths);
    expect(report.text).toContain("Pages in registry: 3; links on map: 1; unplaced: 2");
    expect(report.text).toContain("Unplaced pages:");
    expect(report.text).toContain("- concepts/b");
    expect(report.text).toContain("- entities/c");
    expect(report.text).not.toContain("Unplaced pages:\n- syntheses/topic-map");
    expect(report.text).toContain("wiki_topics_generate");
  });

  it("resolves unqualified wikilinks and /folder/name.md markdown links", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      [
        "---",
        "type: synthesis",
        "title: Topic Map",
        "---",
        "",
        "## Summary",
        "",
        "| # | Topic | Subtopic | What is inside | Pages |",
        "|---|---|---|---|---|",
        "",
        "[[a]] and [/concepts/b.md](/concepts/b.md) and [Gamma](entities/c.md)",
        "",
      ].join("\n"),
      "utf-8",
    );
    const report = reportTopicMap(paths);
    expect(report.text).toContain("links on map: 3; unplaced: 0");
  });

  it("flags a summary section without a recognizable table", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      "---\ntype: synthesis\ntitle: Topic Map\n---\n\n## Summary\n\nNo table here.\n",
      "utf-8",
    );
    // Discovery requires a strong table; an explicit path still inspects the page.
    const report = reportTopicMap(paths, { path: "syntheses/topic-map" });
    expect(report.text).toContain("No recognizable summary table");
    expect(report.text).toContain("Pages in registry: 3; links on map: 0; unplaced: 3");
  });

  it("honors an explicit path and errors on a missing one", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeHandwrittenMap(paths);
    const viaPath = reportTopicMap(paths, { path: "syntheses/topic-map" });
    expect(viaPath.mapPage).toBe("syntheses/topic-map");
    const missing = reportTopicMap(paths, { path: "syntheses/nope" });
    expect(missing.text).toContain("Topic map page not found");
    const traversal = reportTopicMap(paths, { path: "../../etc/passwd" });
    expect(traversal.text).toContain("Invalid topic map path");
  });
});

// ── generation ───────────────────────────────────────────

describe("wiki_topics_generate", () => {
  it("creates a new map page with every unplaced page in the bucket", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    expect(result.created).toBe(true);
    expect(result.pageId).toBe("syntheses/topic-map");
    expect(result.unplaced).toBe(3);

    const file = join(paths.wiki, "syntheses", "topic-map.md");
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf-8");
    const parsed = parseKnowledgeDocument(raw, "syntheses/topic-map.md");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.frontmatter.type).toBe("synthesis");
    expect(raw).toContain("## Summary");
    expect(raw).toContain("| # | Topic | Subtopic | What is inside | Pages |");
    expect(raw).toContain("Pages in registry: 3; links on map: 3; unplaced: 3");
    expect(raw).toContain("## Not placed yet");
    for (const id of Object.keys(THREE_PAGES)) {
      expect(raw).toContain(`- [[${id}]]`);
    }

    // The debt is visible: the generated map now links every registry page.
    const report = reportTopicMap(paths);
    expect(report.text).toContain("Pages in registry: 3; links on map: 3; unplaced: 0");
  });

  it("builds the table from the placement file", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeFileSync(
      mapPlanPath(paths),
      JSON.stringify({
        version: 1,
        sections: [
          {
            key: "s1",
            topic: "Alpha",
            subtopic: "1.1 Sub",
            description: "stuff and things",
          },
          {
            key: "s2",
            topic: "Alpha",
            subtopic: "1.2 More",
            description: "other stuff",
          },
        ],
        placement: { "concepts/a": "s1", "concepts/b": "s1", "entities/c": "s2" },
      }),
      "utf-8",
    );
    const result = generateTopicMap(paths, { path: "syntheses/topic-map" });
    expect(result.ok).toBe(true);
    expect(result.placed).toBe(3);
    expect(result.unplaced).toBe(0);

    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    // Byte-compatible row format from issue #333: numbered first row per topic,
    // continuation rows leave # and Topic empty.
    expect(raw).toContain("| 1 | **Alpha** | 1.1 Sub | stuff and things | 2 |");
    expect(raw).toContain("| | | 1.2 More | other stuff | 1 |");
    expect(raw).toContain("Pages in registry: 3; links on map: 3; unplaced: 0");
    expect(raw).toContain("## Alpha");
    expect(raw).toContain("### 1.1 Sub");
    expect(raw).toContain("- [[concepts/a]]");
    expect(raw).not.toContain("## Not placed yet");

    const report = reportTopicMap(paths);
    expect(report.text).toContain("Pages in registry: 3; links on map: 3; unplaced: 0");
  });

  it("group_by=type bootstraps the placement file mechanically", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const result = generateTopicMap(paths, { groupByType: true });
    expect(result.ok).toBe(true);
    expect(result.placed).toBe(3);
    expect(result.unplaced).toBe(0);

    const plan = loadMapPlan(paths);
    expect(plan).toBeDefined();
    const keys = plan?.sections.map((s) => s.key) ?? [];
    expect(keys).toContain("type:concept");
    expect(keys).toContain("type:entity");
    expect(plan?.placement["concepts/a"]).toBe("type:concept");
    expect(plan?.placement["entities/c"]).toBe("type:entity");

    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    expect(raw).toContain("| 1 | **Concepts** |");
    expect(raw).toContain("| 2 | **Entities** |");
  });

  it("preserves frontmatter when regenerating an existing page", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeHandwrittenMap(paths);
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    expect(result.created).toBe(false);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    // Custom frontmatter survives (tags are re-serialized, possibly block-style).
    expect(raw).toContain("custom");
    expect(raw).toContain("keep");
    // The old hand-written table is replaced by the generated one.
    expect(raw).not.toContain("stuff");
    expect(raw).toContain("## Not placed yet");
  });

  it("treats placements pointing at unknown sections as unplaced", () => {
    const paths = makeVault();
    writeRegistry(paths, { "concepts/a": { type: "concept", title: "Alpha" } });
    writeFileSync(
      mapPlanPath(paths),
      JSON.stringify({
        version: 1,
        sections: [],
        placement: { "concepts/a": "deleted-section" },
      }),
      "utf-8",
    );
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    expect(result.unplaced).toBe(1);
    expect(result.report).toContain("treated as unplaced");
  });

  it("does not overwrite a corrupt placement file without group_by", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const corrupt = "{ not json at all";
    writeFileSync(mapPlanPath(paths), corrupt, "utf-8");
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    expect(result.report).toContain("unreadable");
    expect(readFileSync(mapPlanPath(paths), "utf-8")).toBe(corrupt);
  });

  it("rejects path traversal targets", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const result = generateTopicMap(paths, { path: "../../etc/passwd" });
    expect(result.ok).toBe(false);
    expect(result.report).toContain("Invalid topic map path");
  });

  it("collapses newlines in titles so a row can't be split", () => {
    const paths = makeVault();
    writeRegistry(paths, { "concepts/a": { type: "concept", title: "Alpha\nBeta" } });
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    expect(result.unplaced).toBe(1);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    // The title newline is collapsed to a space, keeping the bullet on one line.
    expect(raw).toContain("- [[concepts/a]] — Alpha Beta");
    expect(raw).not.toContain("Alpha\nBeta");
  });

  it("escapes backslashes so they can't escape the cell delimiter", () => {
    const paths = makeVault();
    writeRegistry(paths, { "concepts/a": { type: "concept", title: "De\\lt" } });
    const result = generateTopicMap(paths);
    expect(result.ok).toBe(true);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    // The single backslash in the title is doubled in the generated output.
    expect(raw).toContain("- [[concepts/a]] — De\\\\lt");
  });

  it("localizes headers from synthesisLanguage", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const result = generateTopicMap(paths, { lang: "ru" });
    expect(result.ok).toBe(true);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    expect(raw).toContain("## Резюме");
    expect(raw).toContain("| # | Тема | Подтема | Что внутри | Страницы |");
    expect(raw).toContain("## Ещё не размещено");
    const report = reportTopicMap(paths, { lang: "ru" });
    expect(report.text).toContain("Страниц в реестре: 3");
  });
});

// ── ingest hook (issue #333 part 3) ──────────────────────

describe("syncTopicMapAfterIngest", () => {
  it("appends new pages to a hand-written map under 'Not placed yet'", () => {
    const paths = makeVault();
    writeRegistry(paths, { ...THREE_PAGES, "concepts/new": { type: "concept", title: "New" } });
    writeHandwrittenMap(paths);

    const wrote = syncTopicMapAfterIngest(paths, ["concepts/new"], undefined);
    expect(wrote).toBe(true);

    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    expect(raw).toContain("## Not placed yet");
    expect(raw).toContain("- [[concepts/new]] — New");
    // The hand-written table and detail section are untouched.
    expect(raw).toContain("| 1 | **Alpha** | 1.1 Sub | stuff | 1 |");
    expect(raw).toContain("- [[concepts/a]]");
  });

  it("adds under an existing 'Not placed yet' heading", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      [
        "---",
        "type: synthesis",
        "title: Topic Map",
        "---",
        "",
        "## Summary",
        "",
        "| # | Topic | Subtopic | What is inside | Pages |",
        "|---|---|---|---|---|",
        "",
        "## Not placed yet",
        "",
        "- [[concepts/a]] — Alpha",
        "",
      ].join("\n"),
      "utf-8",
    );
    const wrote = syncTopicMapAfterIngest(paths, ["concepts/b", "entities/c"]);
    expect(wrote).toBe(true);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    expect(raw).toContain("- [[concepts/b]] — Beta");
    expect(raw).toContain("- [[entities/c]] — Gamma");
    // Heading appears exactly once.
    expect(raw.split("## Not placed yet").length).toBe(2);
  });

  it("regenerates the whole map when a placement file exists", () => {
    const paths = makeVault();
    writeRegistry(paths, { ...THREE_PAGES, "concepts/new": { type: "concept", title: "New" } });
    writeFileSync(
      mapPlanPath(paths),
      JSON.stringify({
        version: 1,
        sections: [{ key: "s1", topic: "Alpha", subtopic: "1.1 Sub", description: "stuff" }],
        placement: { "concepts/a": "s1" },
      }),
      "utf-8",
    );
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      "---\ntype: synthesis\ntitle: Topic Map\n---\n\n## Summary\n\nstale body\n",
      "utf-8",
    );
    const wrote = syncTopicMapAfterIngest(paths, ["concepts/new"]);
    expect(wrote).toBe(true);
    const raw = readFileSync(join(paths.wiki, "syntheses", "topic-map.md"), "utf-8");
    expect(raw).toContain("| 1 | **Alpha** | 1.1 Sub | stuff | 1 |");
    expect(raw).toContain("## Not placed yet");
    expect(raw).toContain("- [[concepts/new]] — New");
    expect(raw).not.toContain("stale body");
  });

  it("no-ops when the vault has neither a map nor a placement file", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    const wrote = syncTopicMapAfterIngest(paths, ["concepts/new"]);
    expect(wrote).toBe(false);
    expect(existsSync(join(paths.wiki, "syntheses", "topic-map.md"))).toBe(false);
  });

  it("no-ops when every created page is already linked", () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeHandwrittenMap(paths);
    // concepts/a is already linked on the hand-written map.
    const wrote = syncTopicMapAfterIngest(paths, ["concepts/a"]);
    expect(wrote).toBe(false);
  });

  it("never throws on a broken vault", () => {
    const paths = makeVault();
    // No registry, no map, no plan — must not throw.
    expect(syncTopicMapAfterIngest(paths, ["concepts/x"])).toBe(false);
  });
});

// ── lint integration ─────────────────────────────────────

describe("lint topic-map finding", () => {
  it("reports unplaced pages as a single finding", async () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeHandwrittenMap(paths);
    const report = await runWikiLint(paths, false);
    expect(report).toContain("Topic map");
    expect(report).toContain("2 unplaced page(s) on `syntheses/topic-map`");
    expect(report).toContain("wiki_topics_generate");
  });

  it("stays silent when every page is placed", async () => {
    const paths = makeVault();
    writeRegistry(paths, {
      "concepts/a": { type: "concept", title: "Alpha" },
    });
    writeFileSync(
      join(paths.wiki, "syntheses", "topic-map.md"),
      [
        "---",
        "type: synthesis",
        "title: Topic Map",
        "---",
        "",
        "## Summary",
        "",
        "| # | Topic | Subtopic | What is inside | Pages |",
        "|---|---|---|---|---|",
        "| 1 | **Alpha** | 1.1 Sub | stuff | 1 |",
        "",
        "- [[concepts/a]]",
        "",
      ].join("\n"),
      "utf-8",
    );
    const report = await runWikiLint(paths, false);
    expect(report).not.toContain("unplaced page(s)");
  });

  it("stays silent for vaults without a map", async () => {
    const paths = makeVault();
    writeRegistry(paths, THREE_PAGES);
    writeFileSync(join(paths.wiki, "concepts", "a.md"), "---\ntype: concept\n---\n\nBody.\n");
    const report = await runWikiLint(paths, false);
    expect(report).not.toContain("unplaced page(s)");
  });

  it("checkTopicMapDrift excludes the map page and is undefined without a map", () => {
    const paths = makeVault();
    writeRegistry(paths, {
      ...THREE_PAGES,
      "syntheses/topic-map": { type: "synthesis", title: "T" },
    });
    writeHandwrittenMap(paths);
    const drift = checkTopicMapDrift(paths);
    expect(drift).toBeDefined();
    expect(drift?.pageId).toBe("syntheses/topic-map");
    expect(drift?.unplaced).toEqual(["concepts/b", "entities/c"]);

    const empty = makeVault();
    writeRegistry(empty, THREE_PAGES);
    expect(checkTopicMapDrift(empty)).toBeUndefined();
  });
});

// ── discovery determinism ────────────────────────────────

describe("topic map discovery", () => {
  it("picks the lexicographically first candidate when several exist", () => {
    const paths = makeVault();
    const table = [
      "## Summary",
      "",
      "| # | Topic | Subtopic | What is inside | Pages |",
      "|---|---|---|---|---|",
    ].join("\n");
    writeFileSync(
      join(paths.wiki, "syntheses", "z-map.md"),
      `---\ntype: synthesis\n---\n\n${table}\n`,
    );
    writeFileSync(
      join(paths.wiki, "syntheses", "a-map.md"),
      `---\ntype: synthesis\n---\n\n${table}\n`,
    );
    const found = discoverTopicMapPage(paths);
    expect(found?.pageId).toBe("syntheses/a-map");
  });

  it("ignores pages whose tables lack Topic/Pages columns", () => {
    const paths = makeVault();
    writeFileSync(
      join(paths.wiki, "syntheses", "notes.md"),
      "---\ntype: synthesis\n---\n\n## Summary\n\n| Name | Value |\n|---|---|\n| x | 1 |\n",
    );
    expect(discoverTopicMapPage(paths)).toBeUndefined();
  });

  it("finds maps under any folder, not a fixed path", () => {
    const paths = makeVault();
    writeFileSync(
      join(paths.wiki, "entities", "atlas.md"),
      "---\ntype: entity\n---\n\n## Summary\n\n| # | Topic | Subtopic | What is inside | Pages |\n|---|---|---|---|---|\n",
    );
    expect(discoverTopicMapPage(paths)?.pageId).toBe("entities/atlas");
  });
});
