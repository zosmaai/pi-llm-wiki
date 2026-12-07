/**
 * Stale metadata detection — issue #339.
 *
 * `meta/registry.json` (the page index recall reads) is rebuilt after every
 * write pi-llm-wiki itself makes: tools, ingest, and the `turn_end` guardrail.
 * Pages can also change on disk WITHOUT the extension — `git pull` from
 * another machine, hand edits in Obsidian, sync tools — and those changes
 * stay invisible to recall until the next local write.
 *
 * Detection is mtime-only and cheap (no content hashing): compare the newest
 * `*.md` mtime under `wiki/` against `meta/registry.json`'s own mtime. A
 * missing registry counts as stale. When stale, `rebuildMetadata` runs.
 *
 * Why the registry file's mtime, and why `rebuildMetadata` writes it LAST:
 * after any rebuild of our own — including OKF's generated `wiki/index.md`
 * projections — the registry is the newest file in the vault, so this check
 * is a guaranteed no-op until something changes on disk again. See the write
 * ordering in metadata.ts.
 *
 * Never throws: any failure degrades to "fresh" (no rebuild), so a broken
 * check can never break session start or the agent-start path.
 */

import { type Dirent, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type ProjectionResult, rebuildMetadata } from "./metadata.js";
import type { VaultPaths } from "./utils.js";

export interface StalenessStatus {
  stale: boolean;
  reason: "missing-registry" | "pages-newer" | "fresh" | "check-failed";
  registryMtimeMs?: number;
  newestPageMtimeMs?: number;
}

export interface RebuildIfStaleResult {
  status: StalenessStatus;
  /** Present only when a rebuild ran (status.stale === true). */
  projection?: ProjectionResult;
  /** Set when the rebuild itself threw; detection never throws. */
  error?: string;
}

/**
 * Compare the newest page mtime under wiki/ with the registry's build time.
 * Stat-only, no content reads. Never throws.
 */
export function detectStaleMetadata(paths: VaultPaths): StalenessStatus {
  try {
    const registryPath = join(paths.meta, "registry.json");
    if (!existsSync(registryPath)) {
      return { stale: true, reason: "missing-registry" };
    }
    const registryMtimeMs = statSync(registryPath).mtimeMs;
    const newestPageMtimeMs = newestPageMtime(paths.wiki);
    if (newestPageMtimeMs === undefined) {
      // No pages (or wiki/ unreadable): nothing can be newer than the registry.
      return { stale: false, reason: "fresh", registryMtimeMs };
    }
    if (newestPageMtimeMs > registryMtimeMs) {
      return { stale: true, reason: "pages-newer", registryMtimeMs, newestPageMtimeMs };
    }
    return { stale: false, reason: "fresh", registryMtimeMs, newestPageMtimeMs };
  } catch {
    return { stale: false, reason: "check-failed" };
  }
}

/**
 * Detect + rebuild when pages changed on disk outside the extension.
 *
 * The caller is still advised to wrap in try/catch for absolute safety, but
 * this function itself never throws: detection failures report "fresh" and a
 * throwing rebuild is captured in `error`.
 */
export function rebuildIfStale(paths: VaultPaths): RebuildIfStaleResult {
  const status = detectStaleMetadata(paths);
  if (!status.stale) return { status };
  try {
    return { status, projection: rebuildMetadata(paths) };
  } catch (err) {
    return { status, error: (err as Error).message };
  }
}

/**
 * Walk wiki/ recursively and return the newest `*.md` mtime, or undefined
 * when there are no pages (or the directory cannot be read). Symlinks are
 * skipped, matching the vault's other scanners; per-file stat errors are
 * ignored so a single broken entry cannot fail the whole check.
 */
function newestPageMtime(wikiDir: string): number | undefined {
  let newest: number | undefined;
  const stack: string[] = [wikiDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Unreadable or missing directory (the common case is a vault without
      // pages): nothing to compare.
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      try {
        const mtimeMs = lstatSync(full).mtimeMs;
        if (newest === undefined || mtimeMs > newest) newest = mtimeMs;
      } catch {
        // File vanished mid-scan or is unreadable: skip it.
      }
    }
  }
  return newest;
}
