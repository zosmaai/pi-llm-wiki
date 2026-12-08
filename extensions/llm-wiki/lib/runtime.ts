import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { raceWithTimeout } from "./subagent.js";
import { loadTaskConfig, noticesEnabled, TASK_DEFAULTS, type TaskConfig } from "./task-config.js";
import { resolveVaultPaths } from "./utils.js";

// Runtime keyed by the pi API that owns it, so callers holding only the fake
// pi (test harnesses) can drain the background tasks the extension starts
// internally without a reference to the Runtime itself.
const runtimesByApi = new WeakMap<ExtensionAPI, Runtime>();

/**
 * Background-task runtime for the LLM Wiki (issue #64, part of #63).
 *
 * Provides two primitives, ported from pi-observational-memory's proven
 * pattern, that let the extension perform LLM work WITHOUT blocking the main
 * agent turn:
 *
 *   - launchTask(): fire-and-forget a detached promise that may outlive the
 *     current turn. The in-flight promise is stored so callers can await it at
 *     compaction / session exit (so background work is never silently lost),
 *     but the agent loop itself never blocks on it. Single-flight per label
 *     to avoid pile-ups.
 *
 *   - resolveModel(): pick the model for background work — configured
 *     `taskModel` → session model fallback → API-key resolution. Returns a
 *     discriminated result so callers degrade gracefully (keep the existing
 *     synchronous main-agent flow) when no model / API key is available.
 *
 * This module introduces NO user-facing behavior on its own; it is the
 * infrastructure that issues #65 (background ingest), #66 (background
 * embeddings) and #69 (model selection) build upon.
 */

export type ResolveResult =
  | {
      ok: true;
      model: unknown;
      apiKey: string;
      headers?: Record<string, string | null>;
      /**
       * Stream function for the model's API (issue #222): the provider's own
       * `streamSimple` when the model belongs to an extension-registered
       * provider whose api pi-ai's default stream path cannot resolve.
       */
      streamFn?: unknown;
      /** Provider-scoped env from auth resolution (pi >= 0.85). */
      env?: Record<string, string>;
    }
  | { ok: false; reason: string };

type NotifyLevel = "info" | "warning" | "error";
type Notify = (message: string, type?: NotifyLevel) => void;

export interface ResolveCtx {
  /** Current session model (may be undefined when the session has no model). */
  model: unknown;
  modelRegistry: {
    find(provider: string, id: string): unknown;
    getApiKeyAndHeaders(model: unknown): Promise<{
      ok: boolean;
      apiKey?: string;
      headers?: Record<string, string | null>;
      /** Auth-provided endpoint redirect (pi >= 0.85); beats the catalogue baseUrl. */
      baseUrl?: string;
      /** Provider-scoped env values (pi >= 0.85); must reach the stream options. */
      env?: Record<string, string>;
    }>;
    /**
     * Registered extension provider config (issue #222). Optional: pi < 0.85
     * has no such method (it registers provider streamSimples directly into
     * pi-ai's registry instead), in which case the default stream path is used.
     */
    getRegisteredProviderConfig?(
      provider: string,
    ): { api?: string; streamSimple?: unknown } | undefined;
  };
  hasUI: boolean;
  ui?: { notify: Notify };
}

export interface LaunchCtx {
  hasUI: boolean;
  ui?: { notify: Notify };
}

export class Runtime {
  config: TaskConfig = { ...TASK_DEFAULTS };

  /**
   * Extension API handle, attached at registration. Used by `report()` to emit
   * visible completion messages for background actions (issue #77). Optional so
   * the Runtime stays unit-testable without a live `pi`.
   */
  pi?: ExtensionAPI;

  /**
   * Vault meta dir for the durable report log (issue #303). Resolved by
   * {@link ensureConfig} once a session cwd is known; stays undefined until
   * then, which disables the durable copy — a report must never land in
   * whatever directory the host process happens to run from.
   */
  private metaDir?: string;

  /** Labels of tasks currently in flight (single-flight guard per label). */
  private inFlightLabels = new Set<string>();
  /** All in-flight task promises, keyed for await-at-exit and dedupe. */
  private inFlight = new Map<string, Promise<void>>();
  /** Whether we've already surfaced a model-resolution failure (avoid spam). */
  resolveFailureNotified = false;

  ensureConfig(cwd: string): void {
    this.config = loadTaskConfig(cwd);
    // Resolve the vault's meta dir alongside the config (issue #303) so
    // report() can keep a durable copy of every report. Resolved from the
    // session cwd only — never from the host process's working directory.
    try {
      this.metaDir = resolveVaultPaths(cwd).meta;
    } catch {
      this.metaDir = undefined;
    }
  }

  /** True if a task with this label is currently running. */
  isInFlight(label: string): boolean {
    return this.inFlightLabels.has(label);
  }

  /** Number of background tasks currently running. */
  get pendingCount(): number {
    return this.inFlight.size;
  }

  /**
   * Resolve the model + auth for background work.
   *
   * Precedence (issue #69): per-call `override` → configured `taskModel` →
   * session model. Each configured layer is applied only when the model is
   * found in the registry; a missing layer warns (when UI is available) and
   * falls through to the next. Returns { ok: false } when nothing resolves or
   * no API key exists, so callers can fall back to the synchronous
   * main-agent path.
   */
  async resolveModel(
    ctx: ResolveCtx,
    override?: { provider: string; id: string },
  ): Promise<ResolveResult> {
    let model = ctx.model;

    // Configured taskModel layer (beats the session model).
    const configured = this.config.taskModel;
    if (configured) {
      const found = ctx.modelRegistry.find(configured.provider, configured.id);
      if (found) {
        model = found;
      } else if (ctx.hasUI && ctx.ui) {
        ctx.ui.notify(
          `LLM Wiki: configured task model ${configured.provider}/${configured.id} not found, using session model`,
          "warning",
        );
      }
    }

    // Per-call override layer (beats both config and session).
    if (override) {
      const found = ctx.modelRegistry.find(override.provider, override.id);
      if (found) {
        model = found;
      } else if (ctx.hasUI && ctx.ui) {
        ctx.ui.notify(
          `LLM Wiki: model override ${override.provider}/${override.id} not found, using ${
            configured ? "configured/session" : "session"
          } model`,
          "warning",
        );
      }
    }

    if (!model) {
      return {
        ok: false,
        reason: "no model available (session has no model and no taskModel configured)",
      };
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
      const provider = (model as { provider?: string }).provider ?? "unknown";
      return { ok: false, reason: `no API key for provider "${provider}"` };
    }
    // Extension-registered providers (issue #222): pi-ai's default stream path
    // may not be able to resolve their api (e.g. claude-bridge on pi 0.85+), so
    // surface the provider's own streamSimple for the sub-agent stream. On pi
    // < 0.85 the registry method is absent (?.) and the default path — which
    // already knows extension streamSimples — is used instead.
    const modelProvider = (model as { provider?: string }).provider;
    const registered = modelProvider
      ? ctx.modelRegistry.getRegisteredProviderConfig?.(modelProvider)
      : undefined;
    const streamFn =
      registered?.streamSimple && registered.api === (model as { api?: string }).api
        ? registered.streamSimple
        : undefined;
    // Auth can redirect the endpoint (e.g. GitHub Copilot business vs
    // individual accounts) and/or carry provider-scoped env values (pi >=
    // 0.85). Streaming against the catalogue values yields 421 Misdirected
    // Request and the synthesis silently produces nothing (issue #222).
    const authedModel = auth.baseUrl ? { ...(model as object), baseUrl: auth.baseUrl } : model;
    return {
      ok: true,
      model: authedModel,
      apiKey: auth.apiKey ?? "",
      headers: auth.headers,
      env: auth.env,
      streamFn,
    };
  }

  /**
   * Fire-and-forget a background task.
   *
   * The work runs in a detached promise so the caller (an agent hook/tool)
   * is never blocked. Errors are caught and surfaced via the UI (when
   * available) instead of crashing the agent. Single-flight per label: if a
   * task with the same label is already running, the new request is dropped
   * and the existing promise is returned.
   *
   * The returned promise resolves when the work completes; hold onto it (or
   * call awaitAll) to drain background work before compaction/exit.
   */
  launchTask(ctx: LaunchCtx, label: string, work: () => Promise<void>): Promise<void> {
    const existing = this.inFlight.get(label);
    if (existing) {
      // Make the silent drop visible (issue #303): a second /wiki-run that
      // no-ops reads as "the command did nothing". Best-effort — a throwing
      // notify must not break the drop path.
      try {
        if (ctx.hasUI && ctx.ui) {
          ctx.ui.notify(`LLM Wiki: ${label} already running, skipping duplicate`, "info");
        }
      } catch {
        // never throw from reporting
      }
      return existing;
    }

    // Capture ctx properties synchronously — after `await work()` the extension
    // ctx may be stale (e.g. after newSession/fork/switchSession/reload), and
    // accessing ctx.hasUI or ctx.ui on a stale proxy throws.
    const hasUI = ctx.hasUI;
    const ui = ctx.ui;

    this.inFlightLabels.add(label);
    // biome-ignore lint/style/useConst: referenced inside its own initializer (finally block)
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        await work();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        // Best-effort: even the captured ui can throw when the session was
        // torn down (stale ctx). A failed error-notify must not escape into
        // the finally path (issue #303) — fall back to the console.
        try {
          if (hasUI && ui) ui.notify(`LLM Wiki: ${label} failed: ${msg}`, "warning");
        } catch {
          console.warn(`[llm-wiki] ${label} failed: ${msg}`);
        }
      } finally {
        this.inFlightLabels.delete(label);
        if (this.inFlight.get(label) === promise) this.inFlight.delete(label);
      }
    })();
    this.inFlight.set(label, promise);
    return promise;
  }

  /**
   * Report a completed background action to the user (issue #77).
   *
   * Every mutating wiki action runs off the agent's critical path; this is how
   * the work becomes visible. Emits a `wiki-action-report` custom message,
   * shown in the UI when notices are enabled (the `notices` config, default
   * on) and otherwise injected silently. Delivered as `nextTurn` so it never
   * interrupts or triggers a turn. Never throws — reporting must not crash the
   * background task that called it.
   *
   * Every report is also appended to the vault's durable log
   * `meta/background-reports.md` BEFORE delivery is attempted (issue #303):
   * delivery is fire-and-forget, so a torn-down session or a throwing
   * `sendMessage` would otherwise lose the report entirely. When delivery
   * fails and the durable copy exists, `opts.notify` (if provided) is called
   * best-effort to point the user at the file.
   */
  report(summary: string, opts?: { display?: boolean; notify?: (message: string) => void }): void {
    if (!this.pi || !summary) return;
    const display = opts?.display ?? noticesEnabled(this.config);
    const persisted = this.persistReport(summary);
    try {
      this.pi.sendMessage(
        { customType: "wiki-action-report", content: summary, display },
        { deliverAs: "nextTurn" },
      );
    } catch {
      // Reporting is best-effort; a stale/torn-down session must not propagate.
      // Point the user at the durable copy so the report stays recoverable
      // (issue #303). Only claim the file when it was actually written, and
      // wrap the notify: a stale ctx can throw.
      if (persisted && opts?.notify) {
        try {
          opts.notify("wiki report written to meta/background-reports.md");
        } catch {
          // never throw from reporting
        }
      }
    }
  }

  /**
   * Append a report to the vault's durable log (issue #303) so it survives a
   * failed nextTurn delivery or a torn-down session. Only writes when the
   * vault root is known (ensureConfig has run). Best-effort: never throws.
   *
   * @returns true when the entry was written to the durable log.
   */
  private persistReport(summary: string): boolean {
    if (!this.metaDir) return false;
    const file = join(this.metaDir, "background-reports.md");
    try {
      mkdirSync(dirname(file), { recursive: true });
      // Plain append, no existsSync check: check-then-use would be a
      // file-system race (CodeQL js/file-system-race) and buys nothing here —
      // appending to a missing file just creates it.
      appendFileSync(file, `\n## ${new Date().toISOString()}\n\n${summary}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Run a mutating action in the background and report its result (issue #77).
   *
   * Thin wrapper over `launchTask`: `work` performs the off-thread mutation and
   * returns a one-line human summary (or null to stay silent). On success the
   * summary is surfaced via `report()`. Single-flight, error-isolated, and
   * awaited-at-exit exactly like `launchTask`.
   */
  launchReported(ctx: LaunchCtx, label: string, work: () => Promise<string | null>): Promise<void> {
    return this.launchTask(ctx, label, async () => {
      // Capture synchronously — after `await work()` the extension ctx may be
      // a stale proxy (newSession/fork/switchSession/reload) and accessing
      // ctx.hasUI or ctx.ui on it throws (see launchTask).
      const hasUI = ctx.hasUI;
      const ui = ctx.ui;
      const summary = await work();
      if (summary) {
        // Instant completion feedback: the nextTurn report below is queued for
        // the next user prompt, so without a toast a background task looks
        // stuck. Mirrors the failure notification in launchTask and the
        // success toast already used by wiki_ingest.
        if (hasUI && ui) ui.notify(summary.split("\n")[0].replace(/\*\*/g, ""), "info");
        this.report(summary, {
          // Fallback when nextTurn delivery fails (issue #303): points the
          // user at the durable copy in meta/background-reports.md.
          notify: hasUI && ui ? (message) => ui.notify(message, "info") : undefined,
        });
      }
    });
  }

  /**
   * Await all in-flight background tasks. Call at compaction / session exit so
   * background work is not lost. Never rejects — task errors are already
   * isolated inside launchTask.
   */
  async awaitAll(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }
}

/**
 * Register the shared background runtime and wire it into the extension
 * lifecycle: config is loaded lazily per turn, and in-flight tasks are drained
 * before compaction and on shutdown so background work is never lost.
 *
 * Returns the Runtime instance so concrete background workers (issues #65,
 * #66) can launch tasks on it.
 */
export function registerBackgroundRuntime(pi: ExtensionAPI): Runtime {
  const runtime = new Runtime();
  runtimesByApi.set(pi, runtime);
  // Attach the API so background tasks can emit visible completion reports
  // (issue #77). Done here (not in the constructor) to keep Runtime testable.
  runtime.pi = pi;

  pi.on("turn_start", (_event, ctx) => {
    runtime.ensureConfig(ctx.cwd);
  });

  // Drain in-flight background work before the session is compacted or shut
  // down, so nothing is lost mid-flight.
  pi.on("session_before_compact", async () => {
    await runtime.awaitAll();
  });
  pi.on("session_shutdown", async () => {
    // OMP caps session_shutdown handlers at 2000ms (hardcoded upstream,
    // issue #263). Drain best-effort within budget so teardown stays prompt
    // and OMP doesn't emit a "handler timed out" error; work the budget
    // doesn't reach is abandoned gracefully.
    await raceWithTimeout(runtime.awaitAll(), 1_900, "shutdown drain budget").catch(
      () => undefined,
    );
  });

  return runtime;
}

/**
 * Await every in-flight background task started for `pi` (qmd recovery,
 * embeddings, ingest workers) with no timeout budget — unlike the
 * session_shutdown drain, which abandons work past 1.9s. Tests use this to
 * settle fire-and-forget tasks before deleting temp vaults, so cleanup can
 * never race a late write (ENOTEMPTY under CI load, issue #339). No-op when
 * `pi` has no runtime.
 */
export async function drainBackgroundTasks(pi: ExtensionAPI): Promise<void> {
  await runtimesByApi.get(pi)?.awaitAll();
}
