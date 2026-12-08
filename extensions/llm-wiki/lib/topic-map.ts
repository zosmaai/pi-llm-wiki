import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  createKnowledgeDocument,
  parseKnowledgeDocument,
  writeKnowledgeDocumentFile,
} from "./knowledge-document.js";
import { type Registry, rebuildMetadataLight } from "./metadata.js";
import { fmtDate, readJson, type VaultPaths, writeJson } from "./utils.js";
import { compareCodePoint } from "./vault-format.js";

/**
 * Topic map generation and drift reporting (issue #333).
 *
 * Some vaults keep a hand-written "topic map" page — a `## Summary` section
 * holding a `| # | Topic | Subtopic | What is inside | Pages |` table — as the
 * single entry point into the wiki. The rest of the pipeline ignores it, so it
 * silently drifts (ingest adds pages without touching the map, lint never
 * reports unplaced pages, ensure_page title-slug collisions point the map at
 * pages nobody reads).
 *
 * This module makes the map a generated artifact:
 *
 * - `reportTopicMap`     — read: registry count vs page links on the map,
 *                          unplaced pages, claimed vs actual column sums.
 * - `generateTopicMap`   — write: rebuild the map page from the registry.
 *                          Placement (page → section) lives in
 *                          `meta/map-plan.json`; pages without placement are
 *                          listed under a "not placed yet" heading instead of
 *                          being dropped.
 * - `syncTopicMapAfterIngest` — ingest hook: newly created pages become
 *                          visible map debt in the same commit.
 * - `checkTopicMapDrift` — lint hook: one report-only finding type.
 *
 * Map discovery is content-based and opt-in: any wiki page whose `## Summary`
 * section holds a pipe table with Topic- and Pages-like header columns is a
 * map candidate. Vaults without such a page are untouched by ingest/lint.
 */

/** Default page id for a generated map when none is discovered. */
export const DEFAULT_MAP_PAGE_ID = "syntheses/topic-map";

// ── localization (issue #124 pattern: synthesisLanguage drives headers) ────

interface MapStrings {
  summary: string;
  topic: string;
  subtopic: string;
  whatIsInside: string;
  pages: string;
  notPlacedYet: string;
  mapTitle: string;
  registryCount: string;
  linksOnMap: string;
  unplaced: string;
}

const MAP_STRINGS_EN: MapStrings = {
  summary: "Summary",
  topic: "Topic",
  subtopic: "Subtopic",
  whatIsInside: "What is inside",
  pages: "Pages",
  notPlacedYet: "Not placed yet",
  mapTitle: "Topic Map",
  registryCount: "Pages in registry",
  linksOnMap: "links on map",
  unplaced: "unplaced",
};

const MAP_STRINGS: Record<string, MapStrings> = {
  ru: {
    summary: "Резюме",
    topic: "Тема",
    subtopic: "Подтема",
    whatIsInside: "Что внутри",
    pages: "Страницы",
    notPlacedYet: "Ещё не размещено",
    mapTitle: "Карта тем",
    registryCount: "Страниц в реестре",
    linksOnMap: "ссылок на карте",
    unplaced: "нераспределено",
  },
  fr: {
    summary: "Résumé",
    topic: "Sujet",
    subtopic: "Sous-sujet",
    whatIsInside: "Ce qu'il contient",
    pages: "Pages",
    notPlacedYet: "Non classées",
    mapTitle: "Carte des sujets",
    registryCount: "Pages dans le registre",
    linksOnMap: "liens sur la carte",
    unplaced: "non classées",
  },
  de: {
    summary: "Zusammenfassung",
    topic: "Thema",
    subtopic: "Unterthema",
    whatIsInside: "Was enthält",
    pages: "Seiten",
    notPlacedYet: "Noch nicht eingeordnet",
    mapTitle: "Themenkarte",
    registryCount: "Seiten im Register",
    linksOnMap: "Links auf der Karte",
    unplaced: "nicht eingeordnet",
  },
  ja: {
    summary: "要約",
    topic: "トピック",
    subtopic: "サブトピック",
    whatIsInside: "内容",
    pages: "ページ",
    notPlacedYet: "未配置",
    mapTitle: "トピックマップ",
    registryCount: "レジストリのページ数",
    linksOnMap: "マップ上のリンク",
    unplaced: "未配置",
  },
};

function mapStrings(lang?: string): MapStrings {
  if (lang && MAP_STRINGS[lang]) return MAP_STRINGS[lang];
  return MAP_STRINGS_EN;
}

/** `## Summary`-style headings across all supported synthesis languages. */
const SUMMARY_HEADING_RE = /^##\s+(?:summary|resume|résumé|zusammenfassung|резюме|要約)\s*$/iu;

/** Header cells that identify the Topic / Pages columns (all languages). */
const TOPIC_HEADER_VARIANTS = new Set([
  MAP_STRINGS_EN.topic.toLowerCase(),
  ...Object.values(MAP_STRINGS).map((s) => s.topic.toLowerCase()),
]);
const PAGES_HEADER_VARIANTS = new Set([
  MAP_STRINGS_EN.pages.toLowerCase(),
  ...Object.values(MAP_STRINGS).map((s) => s.pages.toLowerCase()),
]);

/** "Not placed yet" heading variants, for append-only ingest updates. */
const NOT_PLACED_VARIANTS = new Set([
  MAP_STRINGS_EN.notPlacedYet.toLowerCase(),
  ...Object.values(MAP_STRINGS).map((s) => s.notPlacedYet.toLowerCase()),
]);

// ── placement plan (meta/map-plan.json) ──────────────────

export interface TopicMapSection {
  /** Stable unique key referenced by `placement`. */
  key: string;
  /** Topic group label — bolded in the table's first row of the group. */
  topic: string;
  /** Subtopic row label, e.g. "1.1 Client access". */
  subtopic: string;
  /** "What is inside" cell text. */
  description: string;
}

export interface MapPlan {
  version: 1;
  sections: TopicMapSection[];
  /** One entry per placed page: pageId → section key. */
  placement: Record<string, string>;
}

export function mapPlanPath(paths: VaultPaths): string {
  return join(paths.meta, "map-plan.json");
}

/** Read the placement plan; undefined when absent OR unreadable/malformed. */
export function loadMapPlan(paths: VaultPaths): MapPlan | undefined {
  const file = mapPlanPath(paths);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8")) as Partial<MapPlan>;
    if (raw.version !== 1 || !Array.isArray(raw.sections)) return undefined;
    if (!raw.placement || typeof raw.placement !== "object" || Array.isArray(raw.placement)) {
      return undefined;
    }
    const sections = raw.sections.filter(
      (s): s is TopicMapSection =>
        !!s &&
        typeof s.key === "string" &&
        s.key.trim() !== "" &&
        typeof s.topic === "string" &&
        typeof s.subtopic === "string" &&
        typeof s.description === "string",
    );
    return { version: 1, sections, placement: raw.placement as Record<string, string> };
  } catch {
    return undefined;
  }
}

// ── page id / path helpers ───────────────────────────────

function cleanPageId(pageId: string): string {
  return pageId
    .replace(/\\/g, "/")
    .replace(/^\.+\//, "")
    .replace(/\.md$/i, "")
    .trim();
}

/** Resolve a page id to a file under wiki/, rejecting traversal outside it. */
function wikiFileForPageId(paths: VaultPaths, pageId: string): string | undefined {
  const clean = cleanPageId(pageId);
  if (!clean || clean.split("/").includes("..")) return undefined;
  const file = resolve(join(paths.wiki, `${clean}.md`));
  const wikiRoot = resolve(paths.wiki);
  if (file !== wikiRoot && !file.startsWith(wikiRoot + sep)) return undefined;
  return file;
}

function pageIdForFile(paths: VaultPaths, file: string): string {
  const rel = file
    .slice(resolve(paths.wiki).length)
    .replace(/^[\\/]/, "")
    .replace(/\\/g, "/");
  return rel.replace(/\.md$/i, "");
}

function walkMarkdownFiles(dir: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareCodePoint(a.name, b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let stats: Stats;
    try {
      stats = lstatSync(full);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) walkMarkdownFiles(full, out);
    else if (stats.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
  }
}

// ── summary table parsing ────────────────────────────────

export interface SummaryTable {
  header: string[];
  rows: string[][];
  topicCol: number;
  pagesCol: number;
}

function splitTableRow(line: string): string[] | undefined {
  const t = line.trim();
  if (!t.startsWith("|") || !t.endsWith("|") || t.length < 2) return undefined;
  return t
    .slice(1, -1)
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * Find the topic-map summary table in a page body: a pipe table inside (or
 * right after) a `## Summary`-style heading whose header row carries both a
 * Topic-like and a Pages-like cell. Returns undefined when the page holds no
 * recognizable map table.
 */
export function findSummaryTable(body: string): SummaryTable | undefined {
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!SUMMARY_HEADING_RE.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length && j < i + 120; j++) {
      if (/^##\s/.test(lines[j])) break;
      const cells = splitTableRow(lines[j]);
      if (!cells) continue;
      const next = splitTableRow(lines[j + 1] ?? "");
      if (!next || !isTableSeparator(next)) continue;
      const topicCol = cells.findIndex((c) => TOPIC_HEADER_VARIANTS.has(c.toLowerCase()));
      const pagesCol = cells.findIndex((c) => PAGES_HEADER_VARIANTS.has(c.toLowerCase()));
      if (topicCol < 0 || pagesCol < 0 || cells.length < 4) continue;
      const rows: string[][] = [];
      for (let k = j + 2; k < lines.length; k++) {
        const row = splitTableRow(lines[k]);
        if (!row) break;
        rows.push(row);
      }
      return { header: cells, rows, topicCol, pagesCol };
    }
  }
  return undefined;
}

/** Sum the numeric cells of the table's Pages column (claimed page count). */
export function sumPagesColumn(table: SummaryTable): number | undefined {
  let sum = 0;
  let sawNumeric = false;
  for (const row of table.rows) {
    const cell = row[table.pagesCol];
    if (cell === undefined) continue;
    const n = Number.parseInt(cell.replace(/[^\d-]/g, ""), 10);
    if (Number.isFinite(n)) {
      sum += n;
      sawNumeric = true;
    }
  }
  return sawNumeric ? sum : undefined;
}

// ── link extraction / resolution ─────────────────────────

/** All wikilink + markdown-link targets in a body (external URLs skipped). */
export function extractPageLinkTargets(body: string): string[] {
  const targets: string[] = [];
  for (const m of body.matchAll(/\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g)) {
    targets.push(m[1].trim());
  }
  for (const m of body.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
    const t = m[1].trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(t)) continue; // http:, mailto:, ...
    targets.push(t);
  }
  return targets;
}

/**
 * Resolve link targets to registry page ids. Exact ids match directly;
 * unqualified wikilinks and `/folder/name.md` style links match when the
 * basename is unique across the registry.
 */
export function resolveLinkTargets(targets: string[], pageIds: string[]): Set<string> {
  const idSet = new Set(pageIds);
  const byBase = new Map<string, string[]>();
  for (const id of pageIds) {
    const base = id.split("/").pop() ?? id;
    const list = byBase.get(base);
    if (list) list.push(id);
    else byBase.set(base, [id]);
  }
  const resolved = new Set<string>();
  for (const raw of targets) {
    let t = raw
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.?\//, "");
    t = t.split("#")[0];
    t = t.replace(/\.md$/i, "");
    if (!t) continue;
    if (idSet.has(t)) {
      resolved.add(t);
      continue;
    }
    const base = t.split("/").pop() ?? t;
    const candidates = byBase.get(base);
    if (candidates && candidates.length === 1) resolved.add(candidates[0]);
  }
  return resolved;
}

// ── discovery ────────────────────────────────────────────

export interface TopicMapDiscovery {
  pageId: string;
  /** Raw file content (frontmatter included). */
  body: string;
}

/**
 * Find the vault's topic map page: any wiki .md file whose `## Summary`
 * section holds a Topic/Pages table. Deterministic — when several candidates
 * exist, the lexicographically first page id wins. Vaults without a map get
 * undefined, which keeps ingest/lint bookkeeping opt-in.
 */
export function discoverTopicMapPage(
  paths: VaultPaths,
  preloaded?: Array<{ id: string; body: string }>,
): TopicMapDiscovery | undefined {
  const candidates: TopicMapDiscovery[] = [];
  if (preloaded) {
    for (const page of preloaded) {
      if (findSummaryTable(page.body)) candidates.push({ pageId: page.id, body: page.body });
    }
  } else {
    const files: string[] = [];
    walkMarkdownFiles(paths.wiki, files);
    for (const file of files) {
      let body: string;
      try {
        body = readFileSync(file, "utf-8");
      } catch {
        continue;
      }
      if (!findSummaryTable(body)) continue;
      candidates.push({ pageId: pageIdForFile(paths, file), body });
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => compareCodePoint(a.pageId, b.pageId));
  return candidates[0];
}

// ── drift check (read + lint) ────────────────────────────

export interface TopicMapDrift {
  pageId: string;
  /** Registry pages with no link on the map (map page itself excluded). */
  unplaced: string[];
}

export function checkTopicMapDrift(
  paths: VaultPaths,
  preloaded?: Array<{ id: string; body: string }>,
): TopicMapDrift | undefined {
  const map = discoverTopicMapPage(paths, preloaded);
  if (!map) return undefined;
  const registry = readJson<Registry | null>(join(paths.meta, "registry.json"), null);
  if (!registry) return undefined;
  return driftForMap(registry, map.pageId, map.body);
}

function driftForMap(registry: Registry, mapPageId: string, mapBody: string): TopicMapDrift {
  // The map page is the container, not content: exclude it from the count.
  const contentIds = Object.keys(registry.pages).filter((id) => id !== mapPageId);
  const linked = resolveLinkTargets(extractPageLinkTargets(mapBody), contentIds);
  const unplaced = contentIds.filter((id) => !linked.has(id)).sort(compareCodePoint);
  return { pageId: mapPageId, unplaced };
}

// ── wiki_topics (read report) ────────────────────────────

export interface TopicMapReport {
  text: string;
  mapPage?: string;
  registryCount?: number;
  linksOnMap?: number;
  unplacedCount?: number;
}

export function reportTopicMap(
  paths: VaultPaths,
  opts: { path?: string; lang?: string } = {},
): TopicMapReport {
  const s = mapStrings(opts.lang);
  const registry = readJson<Registry | null>(join(paths.meta, "registry.json"), null);
  if (!registry) {
    return {
      text: "No wiki registry found — run wiki_rebuild_meta (or wiki_bootstrap) first.",
    };
  }

  let mapPageId: string | undefined;
  let mapBody: string | undefined;
  if (opts.path) {
    const clean = cleanPageId(opts.path);
    const file = wikiFileForPageId(paths, opts.path);
    if (!file) {
      return { text: `Invalid topic map path: ${opts.path}` };
    }
    mapPageId = clean;
    if (!existsSync(file)) {
      return { text: `Topic map page not found: ${clean}.md (wiki/${clean}.md)` };
    }
    try {
      mapBody = readFileSync(file, "utf-8");
    } catch {
      return { text: `Could not read topic map page: ${clean}.md` };
    }
  } else {
    const discovered = discoverTopicMapPage(paths);
    if (discovered) {
      mapPageId = discovered.pageId;
      mapBody = discovered.body;
    }
  }

  const registryCount = Object.keys(registry.pages).length;

  if (mapPageId === undefined || mapBody === undefined) {
    return {
      text: [
        "No topic map found in this vault.",
        "",
        "A topic map is a wiki page with a `## Summary` section holding a table like:",
        "",
        "| # | Topic | Subtopic | What is inside | Pages |",
        "|---|---|---|---|---|",
        "",
        "Create one by hand, or run wiki_topics_generate to generate it from the",
        "registry (placement lives in .llm-wiki/meta/map-plan.json).",
        "",
        `${s.registryCount}: ${registryCount}`,
      ].join("\n"),
      registryCount,
    };
  }

  const drift = driftForMap(registry, mapPageId, mapBody);
  const table = findSummaryTable(mapBody);
  const claimed = table ? sumPagesColumn(table) : undefined;
  // The map page is the container, not content: exclude it from the count.
  const contentCount = Object.keys(registry.pages).filter((id) => id !== mapPageId).length;

  const lines = ["🗺️ LLM Wiki topic map", `Map page: \`${mapPageId}.md\``];
  if (table) {
    lines.push(
      `Summary table: ${table.rows.length} row(s); Pages column sums to ${claimed ?? "non-numeric"}`,
    );
  } else {
    lines.push(
      "No recognizable summary table on the map page (expected a `## Summary` table with Topic and Pages columns).",
    );
  }
  lines.push(
    "",
    `${s.registryCount}: ${contentCount}; ${s.linksOnMap}: ${contentCount - drift.unplaced.length}; ${s.unplaced}: ${drift.unplaced.length}`,
  );
  if (drift.unplaced.length > 0) {
    lines.push("", "Unplaced pages:");
    for (const id of drift.unplaced) lines.push(`- ${id}`);
    lines.push(
      "",
      "Fix drift: run wiki_topics_generate (rebuilds the map from the registry;",
      "placement lives in .llm-wiki/meta/map-plan.json).",
    );
  }

  return {
    text: lines.join("\n"),
    mapPage: mapPageId,
    registryCount: contentCount,
    linksOnMap: contentCount - drift.unplaced.length,
    unplacedCount: drift.unplaced.length,
  };
}

// ── wiki_topics_generate (write) ─────────────────────────

export interface TopicMapGenerateOptions {
  /** Target page id, e.g. "syntheses/topic-map". Default: discovered map, else DEFAULT_MAP_PAGE_ID. */
  path?: string;
  /** "type": mechanically place unplaced pages into page-type sections. */
  groupByType?: boolean;
  lang?: string;
}

export interface TopicMapGenerateResult {
  ok: boolean;
  report: string;
  pageId?: string;
  created?: boolean;
  placed?: number;
  unplaced?: number;
  sections?: number;
}

function prettifyType(type: string): string {
  const pretty = type.replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  if (/y$/i.test(pretty)) return `${pretty.slice(0, -1)}ies`;
  return `${pretty}s`;
}

function escCell(text: string): string {
  // Make a title safe inside a GFM table cell. Escape backslashes first so the
  // pipes added below aren't re-escaped, then escape the pipe that delimits
  // columns, then collapse CR/LF so a title can't split the row it lands in.
  // (js/incomplete-sanitization.)
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/[\r\n]+/g, " ");
}

function readRegistryOrRebuild(paths: VaultPaths): Registry | undefined {
  const existing = readJson<Registry | null>(join(paths.meta, "registry.json"), null);
  if (existing) return existing;
  const projection = rebuildMetadataLight(paths);
  return projection.ok ? (projection.registry ?? undefined) : undefined;
}

export function generateTopicMap(
  paths: VaultPaths,
  opts: TopicMapGenerateOptions = {},
): TopicMapGenerateResult {
  const s = mapStrings(opts.lang);
  const registry = readRegistryOrRebuild(paths);
  if (!registry) {
    return { ok: false, report: "No wiki registry found — run wiki_rebuild_meta first." };
  }

  // Resolve the target page.
  let pageId: string;
  if (opts.path) {
    const clean = cleanPageId(opts.path);
    if (!wikiFileForPageId(paths, opts.path)) {
      return { ok: false, report: `Invalid topic map path: ${opts.path}` };
    }
    pageId = clean;
  } else {
    pageId = discoverTopicMapPage(paths)?.pageId ?? DEFAULT_MAP_PAGE_ID;
  }
  const mapFile = wikiFileForPageId(paths, pageId);
  if (!mapFile) return { ok: false, report: `Invalid topic map path: ${pageId}` };
  const created = !existsSync(mapFile);

  // Placement plan. A corrupt plan is never silently overwritten without
  // group_by=type (which starts fresh by definition).
  const planExists = existsSync(mapPlanPath(paths));
  const loadedPlan = loadMapPlan(paths);
  const planCorrupt = planExists && loadedPlan === undefined;
  const plan: MapPlan = loadedPlan ?? { version: 1, sections: [], placement: {} };
  let planChanged = false;

  const contentIds = Object.keys(registry.pages)
    .filter((id) => id !== pageId)
    .sort(compareCodePoint);

  // Mechanical bootstrapping (issue #333 reference-implementation mode 1).
  if (opts.groupByType) {
    const sectionByKey = new Map(plan.sections.map((sec) => [sec.key, sec]));
    const types: string[] = [];
    for (const id of contentIds) {
      const type = String(registry.pages[id]?.type ?? "unknown");
      if (!types.includes(type)) types.push(type);
    }
    for (const type of types) {
      const key = `type:${type}`;
      if (!sectionByKey.has(key)) {
        plan.sections.push({
          key,
          topic: prettifyType(type),
          subtopic: prettifyType(type),
          description: "Auto-placed by page type (wiki_topics_generate group_by=type).",
        });
        planChanged = true;
      }
    }
    const sectionKeys = new Set(plan.sections.map((sec) => sec.key));
    for (const id of contentIds) {
      const existing = plan.placement[id];
      if (existing && sectionKeys.has(existing)) continue;
      const type = String(registry.pages[id]?.type ?? "unknown");
      plan.placement[id] = `type:${type}`;
      planChanged = true;
    }
  }

  // Bucket pages by placement.
  const sectionKeys = new Set(plan.sections.map((sec) => sec.key));
  const placedBySection = new Map<string, string[]>();
  const unplaced: string[] = [];
  const orphanPlacements: string[] = [];
  for (const id of contentIds) {
    const key = plan.placement[id];
    if (key && sectionKeys.has(key)) {
      const list = placedBySection.get(key);
      if (list) list.push(id);
      else placedBySection.set(key, [id]);
    } else {
      unplaced.push(id);
      if (key) orphanPlacements.push(id);
    }
  }
  for (const list of placedBySection.values()) list.sort(compareCodePoint);
  const placedTotal = [...placedBySection.values()].reduce((n, l) => n + l.length, 0);

  // Summary table — byte-compatible with the issue #333 format.
  const rows: string[] = [];
  let topicNum = 0;
  let currentTopic: string | null = null;
  for (const sec of plan.sections) {
    const count = placedBySection.get(sec.key)?.length ?? 0;
    const desc = sec.description.trim() || "—";
    if (sec.topic !== currentTopic) {
      topicNum++;
      currentTopic = sec.topic;
      rows.push(
        `| ${topicNum} | **${escCell(sec.topic)}** | ${escCell(sec.subtopic)} | ${escCell(desc)} | ${count} |`,
      );
    } else {
      rows.push(`| | | ${escCell(sec.subtopic)} | ${escCell(desc)} | ${count} |`);
    }
  }

  // Per-section detail lists — these carry the page links the count line
  // ("links on map") measures.
  const detail: string[] = [];
  let lastTopic: string | null = null;
  for (const sec of plan.sections) {
    const pages = placedBySection.get(sec.key);
    if (!pages || pages.length === 0) continue;
    if (sec.topic !== lastTopic) {
      detail.push("", `## ${sec.topic}`, "");
      lastTopic = sec.topic;
    }
    detail.push(`### ${sec.subtopic}`, "");
    for (const p of pages) detail.push(`- [[${p}]]`);
    detail.push("");
  }

  // Unplaced bucket — debt stays visible instead of being dropped.
  const bucket: string[] = [];
  if (unplaced.length > 0) {
    bucket.push("", `## ${s.notPlacedYet}`, "");
    for (const id of unplaced) {
      const title = String(registry.pages[id]?.title ?? id);
      bucket.push(`- [[${id}]] — ${escCell(title)}`);
    }
    bucket.push("");
  }

  const body = [
    `## ${s.summary}`,
    "",
    `| # | ${s.topic} | ${s.subtopic} | ${s.whatIsInside} | ${s.pages} |`,
    "|---|---|---|---|---|",
    ...rows,
    "",
    `${s.registryCount}: ${contentIds.length}; ${s.linksOnMap}: ${contentIds.length}; ${s.unplaced}: ${unplaced.length}`,
    ...detail,
    ...bucket,
  ].join("\n");

  // Write the page, preserving frontmatter when regenerating an existing one.
  mkdirSync(join(mapFile, ".."), { recursive: true });
  if (!created) {
    let existingRaw = "";
    try {
      existingRaw = readFileSync(mapFile, "utf-8");
    } catch {
      existingRaw = "";
    }
    const parsed = existingRaw ? parseKnowledgeDocument(existingRaw, `${pageId}.md`) : undefined;
    if (parsed?.ok) {
      parsed.document.body = body;
      parsed.document.frontmatter.updated = fmtDate();
      writeKnowledgeDocumentFile(mapFile, parsed.document);
    } else {
      // No frontmatter (or unreadable): the generated artifact takes ownership.
      writeKnowledgeDocumentFile(
        mapFile,
        createKnowledgeDocument(
          `${pageId}.md`,
          {
            type: "synthesis",
            title: s.mapTitle,
            created: fmtDate(),
            updated: fmtDate(),
          },
          body,
        ),
      );
    }
  } else {
    writeKnowledgeDocumentFile(
      mapFile,
      createKnowledgeDocument(
        `${pageId}.md`,
        {
          type: "synthesis",
          title: s.mapTitle,
          created: fmtDate(),
          updated: fmtDate(),
        },
        body,
      ),
    );
  }

  if (planChanged || (opts.groupByType && planCorrupt)) {
    writeJson(mapPlanPath(paths), plan);
  }

  const notes: string[] = [];
  if (orphanPlacements.length > 0) {
    notes.push(
      `⚠️ ${orphanPlacements.length} placement(s) pointed at unknown sections — treated as unplaced.`,
    );
  }
  if (planCorrupt && !opts.groupByType) {
    notes.push(
      "⚠️ meta/map-plan.json was unreadable — starting from an empty placement (file not overwritten).",
    );
  }

  const report = [
    `🗺️ Topic map ${created ? "generated" : "regenerated"}: \`${pageId}.md\``,
    `Sections: ${plan.sections.length} · placed: ${placedTotal} · unplaced: ${unplaced.length}`,
    ...notes,
    "",
    "Placement file: .llm-wiki/meta/map-plan.json (one line per page → section).",
    unplaced.length > 0
      ? `Place the ${unplaced.length} unplaced page(s): edit map-plan.json (sections + placement), then re-run wiki_topics_generate.`
      : "All pages placed.",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ok: true,
    report,
    pageId,
    created,
    placed: placedTotal,
    unplaced: unplaced.length,
    sections: plan.sections.length,
  };
}

// ── ingest hook (part 3 of issue #333) ───────────────────

/**
 * Make ingest-created pages visible as map debt in the same commit.
 *
 * - map-plan.json exists → full regeneration (the map is generate-owned;
 *   new pages have no placement and land in the "not placed yet" bucket).
 * - hand-written map only → append-only: new pages are added under the
 *   "Not placed yet" heading without touching the rest of the page.
 * - no map and no plan → no-op (the feature stays opt-in).
 *
 * Never throws: map bookkeeping must not fail an ingest. Returns whether the
 * vault was written (caller decides whether to rebuild metadata again).
 */
export function syncTopicMapAfterIngest(
  paths: VaultPaths,
  createdPageIds: string[],
  lang?: string,
): boolean {
  try {
    if (createdPageIds.length === 0) return false;
    if (loadMapPlan(paths)) {
      generateTopicMap(paths, { lang });
      return true;
    }
    const map = discoverTopicMapPage(paths);
    if (!map) return false;
    return appendUnplacedToMapPage(paths, map, createdPageIds, lang);
  } catch {
    return false;
  }
}

function appendUnplacedToMapPage(
  paths: VaultPaths,
  map: TopicMapDiscovery,
  createdPageIds: string[],
  lang?: string,
): boolean {
  const s = mapStrings(lang);
  const registry = readJson<Registry | null>(join(paths.meta, "registry.json"), null);
  const pageIds = Object.keys(registry?.pages ?? {});
  const linked = resolveLinkTargets(extractPageLinkTargets(map.body), pageIds);
  const missing = createdPageIds.filter((id) => id !== map.pageId && !linked.has(id));
  if (missing.length === 0) return false;

  const additions = missing.map((id) => {
    const title = registry ? String(registry.pages[id]?.title ?? id) : id;
    return `- [[${id}]] — ${escCell(title)}`;
  });

  const file = wikiFileForPageId(paths, map.pageId);
  if (!file) return false;

  // Preferred path: structured document (frontmatter preserved).
  let existingRaw = "";
  try {
    existingRaw = readFileSync(file, "utf-8");
  } catch {
    existingRaw = "";
  }
  const parsed = existingRaw ? parseKnowledgeDocument(existingRaw, `${map.pageId}.md`) : undefined;
  if (parsed?.ok) {
    const updatedBody = insertIntoBucket(parsed.document.body, additions, s.notPlacedYet);
    if (updatedBody === parsed.document.body) return false;
    parsed.document.body = updatedBody;
    parsed.document.frontmatter.updated = fmtDate();
    writeKnowledgeDocumentFile(file, parsed.document);
    return true;
  }

  // Hand-written page without frontmatter: append to the raw text.
  const updatedRaw = insertIntoBucket(existingRaw, additions, s.notPlacedYet);
  if (updatedRaw === existingRaw) return false;
  writeFileSync(file, updatedRaw.endsWith("\n") ? updatedRaw : `${updatedRaw}\n`, "utf-8");
  return true;
}

/** Insert `- ...` lines under the "not placed yet" heading, creating it if absent. */
function insertIntoBucket(body: string, additions: string[], heading: string): string {
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^##\s+(.*?)\s*$/.exec(lines[i]);
    if (!m) continue;
    if (!NOT_PLACED_VARIANTS.has(m[1].toLowerCase())) continue;
    let j = i + 1;
    while (j < lines.length && !/^##\s/.test(lines[j])) j++;
    lines.splice(j, 0, ...additions);
    return lines.join("\n");
  }
  const trimmed = body.replace(/\n*$/, "");
  return `${trimmed}\n\n## ${heading}\n\n${additions.join("\n")}\n`;
}
