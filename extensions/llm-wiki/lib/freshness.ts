/**
 * Per-page freshness verdict + retirement status (issue #314).
 *
 * Shared by recall (`lib/recall.ts`) and lint (`lib/lint.ts`) so a page's
 * freshness is judged identically everywhere: recall demotes/flags retired
 * pages and exposes the verdict as result metadata; lint reports the same
 * verdicts as findings (report-only, never auto-deletes).
 *
 * Verdict semantics (the issue's bullets 1 and 3 tension, resolved
 * conservatively — see the PR body for #314):
 *   - `stale`:   a VALID `stale_after` exists and `today >= stale_after`.
 *   - `fresh`:   a VALID `stale_after` exists and is still in the future, OR
 *                `stale_after` is absent but a recency signal (`verified`,
 *                the OKF last-verified field, or `updated`) exists.
 *   - `unknown`: `stale_after` is absent AND no recency signal exists —
 *                unknown must NOT be treated as fresh. Also returned for a
 *                present-but-malformed `stale_after` (wrong shape, impossible
 *                date): malformed dates are never coerced into a verdict.
 *
 * Retirement is a SEPARATE dimension from the date verdict: a page can be
 * `fresh` by date and still retired (`status: superseded`), or `stale` and
 * current. Recall consumes `retired` for demotion/exclusion and `verdict`
 * for metadata; lint consumes both.
 */

/** Temporal freshness of a page, judged from `stale_after` + recency signals. */
export type FreshnessVerdict = "fresh" | "stale" | "unknown";

/**
 * Statuses that retire a page from current use. `archived` is excluded from
 * recall by default (opt-in to include); `superseded`/`deprecated`/`void` are
 * still recalled but demoted below fresh candidates and flagged.
 */
export const RETIREMENT_STATUSES = ["superseded", "deprecated", "archived", "void"] as const;
export type RetirementStatus = (typeof RETIREMENT_STATUSES)[number];

const RETIREMENT_SET = new Set<string>(RETIREMENT_STATUSES);

/**
 * Default age (in days) after which a page's last verification/update is
 * reported by lint as "verification outdated" (issue #314). Overridable via
 * the `verificationStaleDays` setting.
 */
export const DEFAULT_VERIFICATION_STALE_DAYS = 90;

/** Raw freshness inputs, taken from frontmatter/registry or a document. */
export interface FreshnessSignals {
  /** `stale_after` value. `undefined`/`null` = absent. */
  stale_after?: unknown;
  /** OKF `verified` field — this repo's last-verified signal. */
  verified?: unknown;
  /** Legacy `updated` timestamp — secondary recency signal. */
  updated?: unknown;
  /** Page `status` (retirement check). */
  status?: unknown;
  /** `superseded_by` pointer (an extension field, not a standard field). */
  superseded_by?: unknown;
}

/** The freshness verdict plus retirement metadata for one page. */
export interface PageFreshness {
  /** Temporal verdict (see module docs). */
  verdict: FreshnessVerdict;
  /** Retirement status when `status` is one of {@link RETIREMENT_STATUSES}. */
  retired: RetirementStatus | null;
  /** Normalized `YYYY-MM-DD` of a VALID `stale_after` (for messages). */
  staleAfter?: string;
  /** Non-empty `superseded_by` pointer when present. */
  supersededBy?: string;
}

/** Leap-year aware (needed to reject impossible dates like 2026-02-30). */
function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
    month - 1
  ];
  return day <= daysInMonth;
}

/**
 * Strict ISO-8601 date/datetime parser for freshness signals.
 *
 * Accepts `YYYY-MM-DD` and full ISO datetimes (with optional seconds,
 * fractional seconds and `Z`/`±HH:MM` offsets). Returns `undefined` for
 * anything else — non-strings, wrong shapes, impossible calendar dates
 * (2026-02-30, month 13, …). Callers must treat `undefined` as "no signal /
 * malformed", never coerce it (issue #314: invalid `stale_after` → unknown).
 */
export function parseIsoDate(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    if (!isCalendarDate(year, month, day)) return undefined;
    return new Date(Date.UTC(year, month - 1, day));
  }

  const dateTime =
    /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/.exec(
      trimmed,
    );
  if (dateTime) {
    const [, y, m, d, hh, mm, ss] = dateTime;
    if (!isCalendarDate(Number(y), Number(m), Number(d))) return undefined;
    if (Number(hh) > 23 || Number(mm) > 59 || Number(ss ?? 0) > 59) return undefined;
    const parsed = Date.parse(trimmed.replace(" ", "T"));
    return Number.isFinite(parsed) ? new Date(parsed) : undefined;
  }

  return undefined;
}

/** Normalized UTC `YYYY-MM-DD` key of a date (stable lexicographic order). */
export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (floor; negative when `to` precedes `from`). */
export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

/** Resolve a `status` value to a retirement status, or `null` when current. */
export function retirementStatus(status: unknown): RetirementStatus | null {
  if (typeof status !== "string") return null;
  const normalized = status.trim().toLowerCase();
  return RETIREMENT_SET.has(normalized) ? (normalized as RetirementStatus) : null;
}

/**
 * Compute a page's freshness verdict + retirement metadata (issue #314).
 *
 * @param signals raw frontmatter/registry values — any shape; malformed
 *   values degrade to "no signal"/"unknown", never throw.
 * @param now injection seam for deterministic tests; defaults to current time.
 */
export function parseFreshness(signals: FreshnessSignals, now: Date = new Date()): PageFreshness {
  const retired = retirementStatus(signals.status);
  const rawPointer = signals.superseded_by;
  const supersededBy =
    typeof rawPointer === "string" && rawPointer.trim() ? rawPointer.trim() : undefined;

  let verdict: FreshnessVerdict;
  let staleAfter: string | undefined;

  if (signals.stale_after !== undefined && signals.stale_after !== null) {
    // Present: must parse. Malformed → unknown, never coerced.
    const parsed = parseIsoDate(signals.stale_after);
    if (!parsed) {
      verdict = "unknown";
    } else {
      staleAfter = formatUtcDate(parsed);
      // "today >= stale_after" → stale (UTC date keys compare lexicographically).
      verdict = formatUtcDate(now) >= staleAfter ? "stale" : "fresh";
    }
  } else {
    // Absent: fresh ONLY when another recency signal exists; else unknown.
    // Unknown must not be treated as fresh.
    const hasRecency =
      parseIsoDate(signals.verified) !== undefined || parseIsoDate(signals.updated) !== undefined;
    verdict = hasRecency ? "fresh" : "unknown";
  }

  return {
    verdict,
    retired,
    ...(staleAfter !== undefined ? { staleAfter } : {}),
    ...(supersededBy !== undefined ? { supersededBy } : {}),
  };
}

/**
 * Latest valid date among raw recency signals (`verified`, `updated`), or
 * `undefined` when none parse. Used by lint for the verification-age finding.
 */
export function latestRecencyDate(values: unknown[]): Date | undefined {
  let latest: Date | undefined;
  for (const value of values) {
    const parsed = parseIsoDate(value);
    if (parsed && (latest === undefined || parsed > latest)) latest = parsed;
  }
  return latest;
}
