import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_VERIFICATION_STALE_DAYS,
  daysBetween,
  formatUtcDate,
  latestRecencyDate,
  parseFreshness,
} from "./freshness.js";
import { createKnowledgeDocument, serializeKnowledgeDocument } from "./knowledge-document.js";
import { buildResolvedBacklinks, buildWikilinkIndex } from "./knowledge-links.js";
import { repairLegacyKnowledgeDocuments } from "./legacy-repair.js";
import { appendEvent, rebuildMetadata, rebuildMetadataLight } from "./metadata.js";
import { readQmdIndexStatus } from "./qmd-indexing.js";
import { checkTopicMapDrift } from "./topic-map.js";
import { fmtDate, slugify, type VaultPaths, writeJson } from "./utils.js";
import {
  assertWritableVault,
  compareCodePoint,
  discoverKnowledgeDocuments,
  inspectVaultFormat,
} from "./vault-format.js";

/**
 * Wiki health scan. Extracted verbatim from tools.ts (issue #77) so the Pi tool
 * and the MCP server run the exact same lint implementation (Phase 1 of #221).
 *
 * Freshness findings (issue #314, report-only — lint never deletes or rewrites
 * pages because of them): pages past `stale_after`, `superseded` pages without
 * a `superseded_by` pointer, and pages whose last verification/update
 * (`verified`/`updated`) is older than `verificationStaleDays` (default 90).
 */
export async function runWikiLint(
  paths: VaultPaths,
  autoFix: boolean,
  opts: { verificationStaleDays?: number } = {},
): Promise<string> {
  const verificationThreshold = opts.verificationStaleDays ?? DEFAULT_VERIFICATION_STALE_DAYS;
  assertWritableVault(paths);
  const qmdStatus = await readQmdIndexStatus(paths);
  let repair: ReturnType<typeof repairLegacyKnowledgeDocuments> | undefined;
  if (autoFix) {
    let projection = rebuildMetadata(paths);
    repair = !projection.ok ? repairLegacyKnowledgeDocuments(paths) : undefined;
    if (repair?.repaired) projection = rebuildMetadata(paths);
    if (!projection.ok) {
      return [
        "# Wiki Lint Report",
        "",
        repair?.repaired ? `Legacy pages repaired: ${repair.repaired}` : "",
        repair?.manifestPath ? `Repair manifest: ${repair.manifestPath}` : "",
        "Projection-blocking diagnostics:",
        ...projection.diagnostics.map(
          (diagnostic) => `- ${diagnostic.code}: ${diagnostic.path}: ${diagnostic.message}`,
        ),
      ]
        .filter(Boolean)
        .join("\n");
    }
  } else {
    const vault = inspectVaultFormat(paths);
    const audit = discoverKnowledgeDocuments(paths);
    const diagnostics = [...vault.diagnostics, ...audit.diagnostics];
    if (vault.blocking || audit.blocking) {
      return [
        "# Wiki Lint Report",
        "",
        "Projection-blocking diagnostics:",
        ...diagnostics.map(
          (diagnostic) => `- ${diagnostic.code}: ${diagnostic.path}: ${diagnostic.message}`,
        ),
      ].join("\n");
    }
  }

  const discovery = discoverKnowledgeDocuments(paths);
  const pages = discovery.documents;
  const wikilinkIndex = buildWikilinkIndex(pages.map((page) => page.id));
  const inbound = Object.fromEntries(pages.map((page) => [page.id, 0]));
  const gapSources = new Map<string, Set<string>>();
  const findings: string[] = [];
  let missingPages = 0;
  let contradictions = 0;

  for (const page of pages) {
    const resolved = buildResolvedBacklinks(page.id, page.body, wikilinkIndex);
    for (const target of resolved.targets) inbound[target]++;
    for (const unresolved of resolved.unresolved) {
      const sources = gapSources.get(unresolved.target) ?? new Set<string>();
      sources.add(page.id);
      gapSources.set(unresolved.target, sources);
      missingPages++;
      findings.push(`Missing page: ${unresolved.target} (in ${page.id})`);
    }
    for (const d of resolved.diagnostics) {
      if (d.code === "link_ambiguous") {
        findings.push(d.message.replace("Ambiguous wikilink: ", "Ambiguous: "));
      }
    }
  }

  let orphans = 0;
  let stalePages = 0;
  let supersededWithoutPointer = 0;
  let outdatedVerification = 0;
  const now = new Date();
  for (const page of pages) {
    if (inbound[page.id] === 0) {
      orphans++;
      findings.push(`Orphan: ${page.id} has no inbound links`);
    }
    if (page.body.includes("⚠️ **Contradiction")) {
      contradictions++;
      findings.push(`Contradiction flagged in ${page.id}`);
    }
    // Freshness findings (issue #314). Report-only: nothing here is auto-fixed
    // or deleted — retirement is an authoring decision.
    const freshness = parseFreshness({
      stale_after: page.frontmatter.stale_after,
      status: page.frontmatter.status,
      verified: page.frontmatter.verified,
      updated: page.frontmatter.updated,
      superseded_by: page.extensions.superseded_by,
    });
    if (freshness.verdict === "stale") {
      stalePages++;
      findings.push(
        freshness.staleAfter
          ? `Stale: ${page.id} — stale_after ${freshness.staleAfter} has passed`
          : `Stale: ${page.id} — stale_after has passed`,
      );
    }
    if (freshness.retired === "superseded" && !freshness.supersededBy) {
      supersededWithoutPointer++;
      findings.push(
        `Superseded without pointer: ${page.id} — add a superseded_by field naming the replacement`,
      );
    }
    // Verification age: the latest valid `verified`/`updated` date. Pages with
    // no date signal at all are not flagged here (verdict `unknown` is recall's
    // concern, not a lint finding).
    const lastTouched = latestRecencyDate([page.frontmatter.verified, page.frontmatter.updated]);
    if (lastTouched && daysBetween(lastTouched, now) > verificationThreshold) {
      outdatedVerification++;
      findings.push(
        `Verification outdated: ${page.id} — last verified/updated ${formatUtcDate(lastTouched)} (> ${verificationThreshold} days ago)`,
      );
    }
  }

  // Topic map drift (issue #333): report-only, one finding type. Vaults
  // without a topic map page are unaffected.
  const mapDrift = checkTopicMapDrift(
    paths,
    pages.map((page) => ({ id: page.id, body: page.body })),
  );
  if (mapDrift && mapDrift.unplaced.length > 0) {
    findings.push(
      `Topic map drift: ${mapDrift.unplaced.length} page(s) not placed on ${mapDrift.pageId} — run wiki_topics_generate`,
    );
  }

  const gaps = [...gapSources.entries()]
    .map(([topic, sources]) => ({ topic, mentionedBy: [...sources].sort(compareCodePoint) }))
    .sort((left, right) => compareCodePoint(left.topic, right.topic));
  let fixesApplied = 0;
  if (autoFix) {
    for (const gap of gaps) {
      if (gap.mentionedBy.length < 2) continue;
      const parts = gap.topic.split("/");
      const name =
        parts.length === 1
          ? parts[0]
          : parts.length === 2 && parts[0] === "concepts"
            ? parts[1]
            : "";
      if (!name || slugify(name) !== name) continue;
      const pagePath = join(paths.wiki, "concepts", `${name}.md`);
      mkdirSync(join(paths.wiki, "concepts"), { recursive: true });
      const document = createKnowledgeDocument(
        `concepts/${name}.md`,
        {
          type: "concept",
          title: name.replace(/-/g, " "),
          created: fmtDate(),
          updated: fmtDate(),
          status: "stub",
        },
        `_Stub auto-created by lint. Expand with content from: ${gap.mentionedBy
          .map((source) => `[${source}](/${source}.md)`)
          .join(", ")}_`,
      );
      try {
        writeFileSync(pagePath, serializeKnowledgeDocument(document), {
          encoding: "utf8",
          flag: "wx",
        });
        fixesApplied++;
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  const reportLines = [
    "# Wiki Lint Report",
    `Generated: ${fmtDate()}`,
    "",
    "## Summary",
    `- Total pages: ${pages.length}`,
    `- Orphans: ${orphans}`,
    `- Missing pages: ${missingPages}`,
    `- Contradictions: ${contradictions}`,
    `- Stale: ${stalePages}`,
    `- Superseded without pointer: ${supersededWithoutPointer}`,
    `- Verification outdated: ${outdatedVerification}`,
    autoFix ? `- Missing-page fixes applied: ${fixesApplied}` : "",
    repair?.repaired ? `- Legacy pages repaired: ${repair.repaired}` : "",
    repair?.manifestPath ? `- Repair manifest: ${repair.manifestPath}` : "",
    "",
    "## Findings",
    findings.length ? findings.map((finding) => `- ${finding}`).join("\n") : "✅ No issues found!",
    "",
  ].filter(Boolean);
  const reportPath = autoFix ? join(paths.outputs, `lint-${fmtDate()}.md`) : undefined;
  // The gap snapshot is generated discovery metadata consumed by wiki_status:
  // persist it on every successful lint so status never reports a stale count.
  // Corrective actions below (report, event, meta rebuild) stay autoFix-only.
  // mkdir mirrors the autoFix report write below: on a fresh checkout the
  // gitignored .discoveries dir does not exist yet (issue #203).
  mkdirSync(paths.discoveries, { recursive: true });
  writeJson(join(paths.discoveries, "gaps.json"), {
    gaps,
    generated: new Date().toISOString(),
  });
  if (autoFix && reportPath) {
    mkdirSync(paths.outputs, { recursive: true });
    writeFileSync(reportPath, `${reportLines.join("\n")}\n`, "utf8");
    appendEvent(paths, {
      kind: "lint",
      orphans,
      missing_pages: missingPages,
      contradictions,
      auto_fix: true,
      legacy_pages_repaired: repair?.repaired ?? 0,
    });
    rebuildMetadataLight(paths);
  }

  const qmdFindings: string[] = [];
  if (qmdStatus.state === "stale") {
    const components = JSON.stringify(
      qmdStatus.repairComponents.length > 0 ? qmdStatus.repairComponents : ["lexical"],
    );
    qmdFindings.push(
      `- QMD index stale (${qmdStatus.indexedManifestHash ? "manifest or model changed" : ""}): repair with \`wiki_reindex(scope="changed", components=${components}, vault="active")\``,
    );
  } else if (qmdStatus.state === "recovering") {
    qmdFindings.push(
      `- QMD swap interrupted (${qmdStatus.swapPhase ?? ""}): restart recovery via \`wiki_reindex(vault="active")\``,
    );
  } else if (qmdStatus.state === "error") {
    qmdFindings.push(
      `- QMD index error: ${qmdStatus.issues[0]?.message ?? "repair with wiki_reindex"} — \`wiki_reindex(scope="changed", components=${JSON.stringify(qmdStatus.repairComponents.length > 0 ? qmdStatus.repairComponents : ["lexical"])}, vault="active")\``,
    );
  } else if (qmdStatus.state === "missing") {
    qmdFindings.push("- QMD index not built yet (informational): run wiki_reindex to build it");
  }

  return [
    "🧹 **LLM Wiki lint complete**",
    "",
    `- Pages: ${pages.length}`,
    `- Orphans: ${orphans}`,
    `- Missing: ${missingPages}`,
    `- Contradictions: ${contradictions}`,
    `- Stale: ${stalePages}`,
    `- Superseded w/o pointer: ${supersededWithoutPointer}`,
    `- Verification outdated: ${outdatedVerification}`,
    autoFix ? `- Missing-page fixes: ${fixesApplied}` : "",
    repair?.repaired ? `- Legacy pages repaired: ${repair.repaired}` : "",
    "",
    reportPath ? `📄 Report: \`${reportPath}\`` : "",
    repair?.manifestPath ? `🛟 Repair manifest: \`${repair.manifestPath}\`` : "",
    gaps.length ? `💡 ${gaps.length} knowledge gap(s) tracked` : "",
    mapDrift && mapDrift.unplaced.length > 0
      ? `🗺️ Topic map: ${mapDrift.unplaced.length} unplaced page(s) on \`${mapDrift.pageId}\` — run wiki_topics_generate`
      : "",
    "",
    "## QMD Index",
    `- State: ${qmdStatus.state}`,
    ...qmdFindings,
  ]
    .filter(Boolean)
    .join("\n");
}
