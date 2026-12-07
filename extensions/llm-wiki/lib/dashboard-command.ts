/**
 * /wiki-dashboard command.
 *
 * Read-only mirror of /wiki-settings: one persistent screen, Esc closes.
 * Unlike settings there is no per-key change — every line is computed once
 * from on-disk vault state (see lib/dashboard.ts) and rendered as plain
 * text through a Container + Text.
 *
 * UI note (issue #369): pi-tui components are resolved lazily through
 * `loadPiTui()` inside the async command handler — never imported at module
 * top level — so hosts without the package keep the rest of the extension
 * loadable and this command degrades to a notify instead.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  type Container,
  fallbackMatchesKey,
  loadPiTui,
  missingTuiExports,
  type TuiModule,
  tuiUnavailableReason,
} from "./commands-ui.js";
import { collectDashboardStats, type DashboardStats } from "./dashboard.js";
import type { Runtime } from "./runtime.js";

type App = ExtensionAPI;

const TYPE_ORDER = [
  "concept",
  "entity",
  "source",
  "skill",
  "analysis",
  "synthesis",
  "requirement",
  "short",
  "shared",
];
const KIND_ORDER = ["observe", "retro", "synth", "intake"];

function orderedPairs(counts: Record<string, number>): string {
  const keys = Object.keys(counts);
  const known = TYPE_ORDER.filter((k) => counts[k] !== undefined);
  const rest = keys
    .filter((k) => !TYPE_ORDER.includes(k))
    .sort()
    .slice(0, 3); // cap the tail: the dashboard is a glance, not a census
  const all = [...known, ...rest];
  if (all.length === 0) return "—";
  return all.map((k) => `${k} ${counts[k]}`).join(" · ");
}

function orderedKinds(counts: Record<string, number>): string {
  const keys = Object.keys(counts);
  const known = KIND_ORDER.filter((k) => counts[k] !== undefined);
  const rest = keys
    .filter((k) => !KIND_ORDER.includes(k))
    .sort()
    .slice(0, 3);
  return [...known, ...rest].map((k) => `${k} ${counts[k]}`).join(" · ");
}

function renderStatsLines(s: DashboardStats): string[] {
  const emb = s.embEnabled ? `${s.embFiles}/${s.pageCount}` : "—";
  return [
    `Wiki Dashboard · ${s.root}`,
    "",
    `Pages   ${s.pageCount} · ${s.sizeKB}KB · ${orderedPairs(s.byType)}`,
    `Fresh   last touch ${s.lastTouch || "never"} · stale(>30d) ${s.staleCount}`,
    `Acts 7d ${s.last7dTotal > 0 ? orderedKinds(s.last7dByKind) : "none"} · total ${s.last7dTotal}/${s.totalEvents}`,
    `Queue   raw ${s.rawQueue} · emb ${emb}`,
    `Links   zero-backlink ${s.zeroBacklinks} · full scan: /wiki-lint`,
    "",
    "Esc to close",
  ];
}

/**
 * One-screen read-only TUI; handles Esc and `q`. Built from the lazily-
 * resolved TUI module (issue #369): the class extends `tui.Container` and
 * renders via `tui.Text`, so it is defined inside this factory.
 */
function makeDashboardScreen(
  tui: TuiModule,
  lines: string[],
  close: (result?: unknown) => void,
): Container {
  const { Container, Text } = tui;
  // ponytail: matchesKey handles every terminal key shape (raw bytes,
  // kitty CSI-u like \u001b[27u for Esc, ctrl combos) — a raw === "\u001b"
  // check only works in terminals without the kitty keyboard protocol,
  // which is exactly where Ghostty users' Esc went nowhere.
  const matchesKey = tui.matchesKey ?? fallbackMatchesKey;

  class DashboardScreen extends Container {
    constructor(lines: string[], close: (result?: unknown) => void) {
      super();
      this.addChild(new Text(lines.join("\n"), 1, 1));
      this.closeFn = close;
    }

    private closeFn: (result?: unknown) => void;

    handleInput(data: string): void {
      if (matchesKey(data, "escape") || matchesKey(data, "q")) {
        this.closeFn();
      }
    }
  }

  // The base class comes from the lazily-resolved module (typed `any`), so
  // the instance cannot be proven assignable to the type-only Container shape;
  // the cast documents that intent.
  return new DashboardScreen(lines, close) as unknown as Container;
}

// ponytail: overlay options matching pi-blackhole's config modal style
const OVERLAY_OPTS = {
  overlay: true,
  overlayOptions: { anchor: "center", width: "92%", maxHeight: "95%" } as const,
};

/**
 * Register the /wiki-dashboard command.
 */
export function registerWikiDashboardCommand(pi: ExtensionAPI, runtime: Runtime): void {
  pi.registerCommand("wiki-dashboard", {
    description:
      "Show a read-only LLM Wiki dashboard (pages, freshness, activity, queue, links, emb)",
    handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      runtime.ensureConfig(ctx.cwd);
      if (!ctx.hasUI) {
        ctx.ui.notify("LLM Wiki: /wiki-dashboard requires an interactive UI.", "warning");
        return;
      }

      // Lazy TUI resolution (issue #369): hosts without pi-tui degrade here
      // instead of failing at extension load time.
      const tui = await loadPiTui();
      const missing = missingTuiExports(tui, ["Container", "Text"]);
      if (tui === null || missing.length > 0) {
        ctx.ui.notify(
          `LLM Wiki: ${tuiUnavailableReason(missing)}. The dashboard needs an interactive TUI.`,
          "warning",
        );
        return;
      }

      const stats = await collectDashboardStats(ctx.cwd);
      await ctx.ui.custom((_tui, _theme, _keybindings, close) => {
        return makeDashboardScreen(tui, renderStatsLines(stats), close);
      }, OVERLAY_OPTS);
    },
  });
}
