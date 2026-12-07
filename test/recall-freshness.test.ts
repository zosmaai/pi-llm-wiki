/**
 * Issue #314 — honor stale_after and retirement status in recall + lint.
 *
 * Covers:
 * - parseFreshness verdicts: fresh / stale / unknown / invalid stale_after
 * - archived pages excluded by default, included with the opt-in flag
 * - superseded pages demoted and flagged, not removed
 * - pages without freshness metadata keep score-based ranking unchanged
 * - lint findings: superseded without pointer, stale pages, outdated
 *   verification — report-only, never auto-fixed
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VERIFICATION_STALE_DAYS,
  daysBetween,
  formatUtcDate,
  latestRecencyDate,
  parseFreshness,
  parseIsoDate,
  retirementStatus,
} from "../extensions/llm-wiki/lib/freshness.js";
import { runWikiLint } from "../extensions/llm-wiki/lib/lint.js";
import { rebuildMetadata } from "../extensions/llm-wiki/lib/metadata.js";
import { formatRecallContext, searchWiki } from "../extensions/llm-wiki/lib/recall.js";
import { ensureVaultStructure, getVaultPaths } from "../extensions/llm-wiki/lib/utils.js";

/** Fixed clock for deterministic verdict tests. */
const NOW = new Date("2026-06-15T12:00:00Z");

describe("parseFreshness (issue #314)", () => {
  it("marks a page with a future stale_after as fresh", () => {
    const result = parseFreshness({ stale_after: "2026-06-16" }, NOW);
    expect(result.verdict).toBe("fresh");
    expect(result.staleAfter).toBe("2026-06-16");
    expect(result.retired).toBeNull();
  });

  it("marks a page as stale when today >= stale_after (boundary inclusive)", () => {
    // Same day → stale ("today >= stale_after").
    expect(parseFreshness({ stale_after: "2026-06-15" }, NOW).verdict).toBe("stale");
    // Past → stale.
    expect(parseFreshness({ stale_after: "2026-06-14" }, NOW).verdict).toBe("stale");
    // Tomorrow → fresh.
    expect(parseFreshness({ stale_after: "2026-06-16" }, NOW).verdict).toBe("fresh");
  });

  it("marks pages without stale_after or recency signals as unknown (never fresh)", () => {
    expect(parseFreshness({}, NOW).verdict).toBe("unknown");
    expect(parseFreshness({ status: "active" }, NOW).verdict).toBe("unknown");
  });

  it("treats a recency signal (verified/updated) as fresh when stale_after is absent", () => {
    expect(parseFreshness({ updated: "2020-01-01" }, NOW).verdict).toBe("fresh");
    expect(parseFreshness({ verified: "2020-01-01" }, NOW).verdict).toBe("fresh");
  });

  it("never coerces a malformed stale_after — verdict is unknown", () => {
    expect(parseFreshness({ stale_after: "not-a-date" }, NOW).verdict).toBe("unknown");
    expect(parseFreshness({ stale_after: "2026-02-30" }, NOW).verdict).toBe("unknown"); // impossible date
    expect(parseFreshness({ stale_after: "2026-13-01" }, NOW).verdict).toBe("unknown"); // month 13
    expect(parseFreshness({ stale_after: 20260615 }, NOW).verdict).toBe("unknown"); // number
    expect(parseFreshness({ stale_after: { date: "2026-06-16" } }, NOW).verdict).toBe("unknown");
    // Malformed overrides an otherwise-present recency signal.
    expect(parseFreshness({ stale_after: "garbage", updated: "2020-01-01" }, NOW).verdict).toBe(
      "unknown",
    );
  });

  it("treats null/empty stale_after as absent", () => {
    expect(parseFreshness({ stale_after: null }, NOW).verdict).toBe("unknown");
    expect(parseFreshness({ stale_after: null, updated: "2020-01-01" }, NOW).verdict).toBe("fresh");
  });

  it("accepts ISO datetimes with timezone suffixes (UTC-date semantics)", () => {
    expect(parseFreshness({ stale_after: "2026-06-16T00:00:00Z" }, NOW).verdict).toBe("fresh");
    // Date part equals today → stale even though the time is late in the day.
    expect(parseFreshness({ stale_after: "2026-06-15T23:59:00Z" }, NOW).verdict).toBe("stale");
    // +09:00 at 05:00 on the 16th is still the 15th in UTC → stale by UTC date.
    expect(parseFreshness({ stale_after: "2026-06-16T05:00:00+09:00" }, NOW).verdict).toBe("stale");
    // Clearly future in UTC → fresh.
    expect(parseFreshness({ stale_after: "2026-06-17T05:00:00+09:00" }, NOW).verdict).toBe("fresh");
  });

  it("detects retirement statuses (case/whitespace tolerant) and ignores current ones", () => {
    expect(parseFreshness({ status: "superseded" }, NOW).retired).toBe("superseded");
    expect(parseFreshness({ status: "  Deprecated " }, NOW).retired).toBe("deprecated");
    expect(parseFreshness({ status: "ARCHIVED" }, NOW).retired).toBe("archived");
    expect(parseFreshness({ status: "void" }, NOW).retired).toBe("void");
    expect(parseFreshness({ status: "stub" }, NOW).retired).toBeNull();
    expect(parseFreshness({ status: "active" }, NOW).retired).toBeNull();
    expect(parseFreshness({ status: 42 }, NOW).retired).toBeNull();
    expect(parseFreshness({}, NOW).retired).toBeNull();
  });

  it("extracts a superseded_by pointer only when it is a non-empty string", () => {
    expect(parseFreshness({ superseded_by: " concepts/new " }, NOW).supersededBy).toBe(
      "concepts/new",
    );
    expect(parseFreshness({ superseded_by: "   " }, NOW).supersededBy).toBeUndefined();
    expect(parseFreshness({ superseded_by: 42 }, NOW).supersededBy).toBeUndefined();
  });

  it("retirement is orthogonal to the date verdict", () => {
    // A superseded page with a future stale_after is date-fresh but retired.
    const result = parseFreshness({ status: "superseded", stale_after: "2026-06-16" }, NOW);
    expect(result.verdict).toBe("fresh");
    expect(result.retired).toBe("superseded");
  });
});

describe("parseIsoDate / helpers (issue #314)", () => {
  it("parses strict ISO dates and rejects everything else", () => {
    expect(parseIsoDate("2026-06-15")).toBeInstanceOf(Date);
    expect(parseIsoDate(" 2026-06-15 ")).toBeInstanceOf(Date);
    expect(parseIsoDate("2024-02-29")).toBeInstanceOf(Date); // leap year
    expect(parseIsoDate("2026-02-29")).toBeUndefined(); // not a leap year
    expect(parseIsoDate("2026-06-15T12:00:00.500Z")).toBeInstanceOf(Date);
    expect(parseIsoDate("2026-06-15T25:00:00Z")).toBeUndefined(); // hour 25
    expect(parseIsoDate("2026-06-15T12:60:00Z")).toBeUndefined(); // minute 60
    expect(parseIsoDate("2026/06/15")).toBeUndefined(); // wrong separator
    expect(parseIsoDate("June 15, 2026")).toBeUndefined();
    expect(parseIsoDate(null)).toBeUndefined();
    expect(parseIsoDate(20260615)).toBeUndefined();
  });

  it("formatUtcDate / daysBetween / latestRecencyDate behave", () => {
    expect(formatUtcDate(new Date("2026-06-15T23:59:59Z"))).toBe("2026-06-15");
    expect(daysBetween(new Date("2026-06-01T00:00:00Z"), new Date("2026-06-15T00:00:00Z"))).toBe(
      14,
    );
    expect(retirementStatus("void")).toBe("void");
    expect(latestRecencyDate(["2020-01-01", "garbage", "2024-05-05"])).toEqual(
      new Date("2024-05-05T00:00:00.000Z"),
    );
    expect(latestRecencyDate(["garbage"])).toBeUndefined();
    expect(DEFAULT_VERIFICATION_STALE_DAYS).toBe(90);
  });
});

describe("recall freshness integration (issue #314)", () => {
  let tmpDir: string;
  let wikiDir: string;
  let prevWikiHome: string | undefined;

  beforeEach(() => {
    tmpDir = join(
      import.meta.dirname,
      "..",
      "tmp",
      `freshness-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    // Sandbox the personal vault like recall.test.ts does.
    prevWikiHome = process.env.WIKI_HOME;
    process.env.WIKI_HOME = join(tmpDir, "home");
    mkdirSync(process.env.WIKI_HOME, { recursive: true });
    wikiDir = join(tmpDir, `wiki-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(wikiDir, ".llm-wiki"), { recursive: true });
    ensureVaultStructure(getVaultPaths(wikiDir));
    writeFileSync(
      join(getVaultPaths(wikiDir).dotWiki, "config.json"),
      JSON.stringify({ name: "Freshness test" }),
    );
  });

  afterEach(() => {
    if (prevWikiHome === undefined) delete process.env.WIKI_HOME;
    else process.env.WIKI_HOME = prevWikiHome;
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  /** Write a page with fully-controlled frontmatter (no implicit dates). */
  function writePage(id: string, frontmatter: Record<string, string>, body: string): string {
    const folder = id.includes("/") ? id.split("/")[0] : "concepts";
    const name = id.includes("/") ? id.split("/").pop()! : id;
    const pagePath = join(wikiDir, ".llm-wiki", "wiki", folder, `${name}.md`);
    const lines = Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`);
    writeFileSync(pagePath, `---\n${lines.join("\n")}\n---\n\n${body}`, "utf-8");
    return `${folder}/${name}`;
  }

  function register(): void {
    expect(rebuildMetadata(getVaultPaths(wikiDir)).ok).toBe(true);
  }

  it("excludes archived pages by default and includes them with the opt-in flag", () => {
    writePage(
      "concepts/legacy-auth",
      { type: "concept", title: "Legacy Auth", status: "archived" },
      "The legacy auth flow used the archived needle token scheme.",
    );
    writePage(
      "concepts/current-auth",
      { type: "concept", title: "Current Auth", status: "active" },
      "The current auth flow uses the needle token scheme.",
    );
    register();
    const paths = getVaultPaths(wikiDir);

    const defaultResults = searchWiki(paths, "needle token", 10);
    expect(defaultResults.map((r) => r.id)).toEqual(["concepts/current-auth"]);

    const optedIn = searchWiki(paths, "needle token", 10, 0, undefined, {
      includeArchived: true,
    });
    expect(optedIn.map((r) => r.id).sort()).toEqual([
      "concepts/current-auth",
      "concepts/legacy-auth",
    ]);
    // Included archived pages are demoted and flagged, never silent.
    const archived = optedIn.find((r) => r.id === "concepts/legacy-auth");
    expect(archived?.deprecated).toBe(true);
  });

  it("demotes superseded pages below fresh candidates and flags them, not removes", () => {
    // The superseded page matches MORE terms (higher raw score via title),
    // the fresh page fewer. After #314 the fresh page still ranks first.
    writePage(
      "concepts/old-way",
      {
        type: "concept",
        title: "Quantum Flux Capacitor Resonator",
        status: "superseded",
        superseded_by: "concepts/new-way",
      },
      "Describes the quantum flux capacitor resonator cascade pipeline in detail.",
    );
    writePage(
      "concepts/new-way",
      { type: "concept", title: "Plain Notes" },
      "Mentions the quantum flux pipeline briefly.",
    );
    register();
    const paths = getVaultPaths(wikiDir);

    const results = searchWiki(paths, "quantum flux", 10);
    // Both recalled — demoted, not removed.
    expect(results.map((r) => r.id).sort()).toEqual(["concepts/new-way", "concepts/old-way"]);
    // Fresh candidate ranks first despite the lower raw score.
    expect(results[0].id).toBe("concepts/new-way");
    const superseded = results.find((r) => r.id === "concepts/old-way");
    expect(superseded?.deprecated).toBe(true);
    expect(superseded?.superseded_by).toBe("concepts/new-way");
    expect(superseded?.freshness).toBe("unknown");
    expect(results[0].deprecated).toBe(false);
  });

  it("flags stale pages in metadata without demoting or removing them", () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    writePage(
      "concepts/old-doc",
      { type: "concept", title: "Old Doc", stale_after: yesterday },
      "Content about the widget calibration procedure.",
    );
    register();
    const paths = getVaultPaths(wikiDir);

    const results = searchWiki(paths, "widget calibration", 10);
    expect(results).toHaveLength(1);
    expect(results[0].freshness).toBe("stale");
    expect(results[0].deprecated).toBe(false);
  });

  it("keeps ranking purely score-based for pages without freshness metadata", () => {
    // No stale_after, no status, no verified/updated anywhere.
    writePage(
      "concepts/strong-match",
      { type: "concept", title: "Zebra Fusion Analyzer" },
      "Body about zebra fusion analyzer instrumentation.",
    );
    writePage(
      "concepts/weak-match",
      { type: "concept", title: "Weak Notes" },
      "Mentions zebra fusion once.",
    );
    register();
    const paths = getVaultPaths(wikiDir);

    const results = searchWiki(paths, "zebra fusion", 10);
    // Original ordering: strong match first (score-descending), unchanged.
    expect(results.map((r) => r.id)).toEqual(["concepts/strong-match", "concepts/weak-match"]);
    for (const r of results) {
      expect(r.freshness).toBe("unknown");
      expect(r.deprecated).toBe(false);
      expect(r.superseded_by).toBeUndefined();
    }
  });

  it("annotates stale/superseded results in rendered recall context", () => {
    const base = {
      id: "concepts/x",
      title: "X",
      type: "concept",
      preview: "preview text",
      path: "/tmp/x.md",
      score: 9,
    };
    const staleOut = formatRecallContext([{ ...base, freshness: "stale" }]);
    expect(staleOut).toContain("stale");
    const supersededOut = formatRecallContext([
      { ...base, deprecated: true, superseded_by: "concepts/y" },
    ]);
    expect(supersededOut).toContain("superseded by [[concepts/y]]");
    // Pages without flags render without any annotation.
    const cleanOut = formatRecallContext([base]);
    expect(cleanOut).not.toContain("⚠️");
    // Links-first mode annotates too.
    const linksOut = formatRecallContext([{ ...base, deprecated: true }], { linksOnly: true });
    expect(linksOut).toContain("retired page");
  });
});

describe("lint freshness findings (issue #314)", () => {
  let tmpDir: string;
  let prevWikiHome: string | undefined;

  beforeEach(() => {
    tmpDir = join(
      import.meta.dirname,
      "..",
      "tmp",
      `freshness-lint-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    prevWikiHome = process.env.WIKI_HOME;
    process.env.WIKI_HOME = join(tmpDir, "home");
    mkdirSync(process.env.WIKI_HOME, { recursive: true });
    ensureVaultStructure(getVaultPaths(tmpDir));
    writeFileSync(
      join(getVaultPaths(tmpDir).dotWiki, "config.json"),
      JSON.stringify({ name: "Freshness lint test" }),
    );
  });

  afterEach(() => {
    if (prevWikiHome === undefined) delete process.env.WIKI_HOME;
    else process.env.WIKI_HOME = prevWikiHome;
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  function writePage(id: string, frontmatter: Record<string, string>, body: string): string {
    const folder = id.includes("/") ? id.split("/")[0] : "concepts";
    const name = id.includes("/") ? id.split("/").pop()! : id;
    const pagePath = join(tmpDir, ".llm-wiki", "wiki", folder, `${name}.md`);
    const lines = Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`);
    writeFileSync(pagePath, `---\n${lines.join("\n")}\n---\n\n${body}`, "utf-8");
    return pagePath;
  }

  const daysAgo = (n: number): string =>
    new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

  /**
   * runWikiLint returns a counts-only summary; the detailed findings land in
   * the written report file (outputs/lint-<date>.md), which is only produced
   * on the autoFix path. Freshness findings are report-only even with
   * autoFix=true (no page is deleted or rewritten because of them), so we
   * use autoFix=true here purely to get the detailed report file.
   */
  async function lintReport(opts: { verificationStaleDays?: number } = {}): Promise<string> {
    await runWikiLint(getVaultPaths(tmpDir), true, opts);
    const outputs = getVaultPaths(tmpDir).outputs;
    const reports = readdirSync(outputs)
      .filter((f) => f.startsWith("lint-"))
      .sort();
    expect(reports.length).toBeGreaterThan(0);
    return readFileSync(join(outputs, reports[reports.length - 1]!), "utf-8");
  }

  /** Remove written lint reports so a subsequent run rewrites them. */
  function clearLintReports(): void {
    const outputs = getVaultPaths(tmpDir).outputs;
    for (const f of readdirSync(outputs)) {
      if (f.startsWith("lint-")) rmSync(join(outputs, f), { force: true });
    }
  }

  it("reports superseded pages without a superseded_by pointer, and not when present", async () => {
    writePage(
      "concepts/sup-no-ptr",
      { type: "concept", title: "Sup No Ptr", status: "superseded" },
      "Old content.",
    );
    writePage(
      "concepts/sup-with-ptr",
      {
        type: "concept",
        title: "Sup With Ptr",
        status: "superseded",
        superseded_by: "concepts/new",
      },
      "Old content.",
    );
    const report = await lintReport();
    expect(report).toContain("Superseded without pointer: concepts/sup-no-ptr");
    expect(report).not.toContain("Superseded without pointer: concepts/sup-with-ptr");
  });

  it("reports pages past stale_after but not future ones", async () => {
    writePage(
      "concepts/past-stale",
      { type: "concept", title: "Past Stale", stale_after: daysAgo(1) },
      "Content.",
    );
    writePage(
      "concepts/future-fresh",
      {
        type: "concept",
        title: "Future Fresh",
        stale_after: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
      },
      "Content.",
    );
    const report = await lintReport();
    expect(report).toContain("Stale: concepts/past-stale");
    expect(report).not.toContain("Stale: concepts/future-fresh");
  });

  it("reports verification older than the threshold (default 90 days), configurable", async () => {
    writePage(
      "concepts/very-old",
      { type: "concept", title: "Very Old", verified: daysAgo(200) },
      "Content.",
    );
    writePage(
      "concepts/recent",
      { type: "concept", title: "Recent", updated: daysAgo(10) },
      "Content.",
    );

    const defaultReport = await lintReport();
    expect(defaultReport).toContain("Verification outdated: concepts/very-old");
    expect(defaultReport).not.toContain("Verification outdated: concepts/recent");

    // Configurable threshold: 300 days → the 200-day-old page is fine.
    clearLintReports();
    const relaxedReport = await lintReport({ verificationStaleDays: 300 });
    expect(relaxedReport).not.toContain("Verification outdated: concepts/very-old");
  });

  it("never auto-fixes freshness findings: pages are kept byte-for-byte", async () => {
    const stalePath = writePage(
      "concepts/kept-stale",
      { type: "concept", title: "Kept Stale", stale_after: daysAgo(5) },
      "Must survive lint.",
    );
    const supPath = writePage(
      "concepts/kept-sup",
      { type: "concept", title: "Kept Sup", status: "superseded" },
      "Must survive lint.",
    );
    const before = {
      stale: readFileSync(stalePath, "utf-8"),
      sup: readFileSync(supPath, "utf-8"),
    };

    const report = await lintReport();
    expect(report).toContain("Stale: concepts/kept-stale");
    expect(report).toContain("Superseded without pointer: concepts/kept-sup");
    // Report-only: no deletion, no rewriting.
    expect(readFileSync(stalePath, "utf-8")).toBe(before.stale);
    expect(readFileSync(supPath, "utf-8")).toBe(before.sup);
  });
});
