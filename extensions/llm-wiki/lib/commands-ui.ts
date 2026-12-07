/**
 * Host-routed UI for the interactive slash commands (model-command,
 * settings-command, dashboard-command).
 *
 * Those commands render through `@earendil-works/pi-tui` components. Under
 * pi the package is a peer dependency and always present; under oh-my-pi
 * (omp) a static top-level import of it used to fail module resolution and
 * take the WHOLE extension down with it (issue #369) — every wiki tool, not
 * just the three slash commands, was lost.
 *
 * This module is the single place that touches pi-tui:
 *   - type-only re-exports under the same names (erased at compile time, so
 *     they never become a runtime import);
 *   - `loadPiTui()`, a lazy resolver that tries the canonical specifier and
 *     falls back to the legacy one, returning null when the host provides
 *     neither. omp ≥ 18 routes the canonical specifier through its
 *     legacy-pi-tui shim (→ @oh-my-pi/pi-tui, API-compatible for everything
 *     used here: Container, Input, SelectList, SettingsList, Spacer, Text,
 *     matchesKey, getKeybindings).
 *   - small fallbacks (keybinding matcher, matchesKey) for hosts whose TUI
 *     surface is incomplete, so a command degrades instead of throwing.
 *
 * Command modules call `loadPiTui()` inside their async command handlers and
 * pass the resolved module into screen factories — never at module top level.
 */

// Type-only imports: erased at compile time, never emitted as runtime imports.
import type {
  Container,
  Input,
  SelectItem,
  SelectListTheme,
  SettingItem,
  SettingsListTheme,
} from "@earendil-works/pi-tui";
import { detectHost } from "./host.js";

export type { Container, Input, SelectItem, SelectListTheme, SettingItem, SettingsListTheme };

/**
 * Runtime shape of the host's pi-tui compatible module. Every member is
 * `any`-typed on purpose: the concrete classes differ between pi
 * (@earendil-works/pi-tui), omp (@oh-my-pi/pi-tui via its legacy shim) and
 * the legacy @mariozechner/pi-tui, but the constructors and methods used by
 * the wiki commands are identical across all three (verified against
 * 0.73.1, 0.85.1 and omp 18.2.7).
 */
/**
 * Runtime class handle from the host's TUI module. Deliberately untyped:
 * pi (@earendil-works/pi-tui), omp (@oh-my-pi/pi-tui via its legacy shim)
 * and the legacy @mariozechner/pi-tui expose the same constructors and
 * methods under different class identities, and loadPiTui casts the
 * resolved module into this shape without compile-time verification.
 * Structural typing here would be fake precision.
 */
// biome-ignore lint/suspicious/noExplicitAny: host-provided TUI classes are structurally identical across hosts but nominally different — see doc comment above
export type TuiComponent = any;

export interface TuiModule {
  Container: TuiComponent;
  Input: TuiComponent;
  SelectList: TuiComponent;
  SettingsList: TuiComponent;
  Spacer: TuiComponent;
  Text: TuiComponent;
  getKeybindings?: () => { matches(data: string, action: string): boolean };
  matchesKey?: (data: string, key: string) => boolean;
}

/** Canonical specifier first; the legacy name is a last-resort fallback. */
const PI_TUI_SPECIFIERS = ["@earendil-works/pi-tui", "@mariozechner/pi-tui"] as const;

let loadPromise: Promise<TuiModule | null> | null = null;

async function importTui(index: number): Promise<TuiModule | null> {
  if (index >= PI_TUI_SPECIFIERS.length) return null;
  try {
    const mod = (await import(PI_TUI_SPECIFIERS[index])) as unknown as TuiModule;
    if (mod && typeof mod.Container === "function") return mod;
    return importTui(index + 1);
  } catch {
    return importTui(index + 1);
  }
}

/**
 * Resolve the host's pi-tui compatible module (once per process).
 * Returns null when the host provides no usable TUI package — callers must
 * then degrade gracefully (notify + non-interactive path), never throw.
 */
export function loadPiTui(): Promise<TuiModule | null> {
  if (!loadPromise) {
    loadPromise = importTui(0).catch(() => {
      loadPromise = null; // let a later invocation retry
      return null;
    });
  }
  return loadPromise;
}

/** Names of the required exports the resolved module is missing (empty = ok). */
export function missingTuiExports(mod: TuiModule | null, names: string[]): string[] {
  if (!mod) return [...names];
  return names.filter(
    (name) => typeof (mod as unknown as Record<string, unknown>)[name] !== "function",
  );
}

/**
 * Fallback keybinding matcher for hosts without `getKeybindings`. Covers the
 * default `tui.select.*` bindings (arrows, Enter, Esc / kitty-Esc / ctrl+c)
 * so the picker stays navigable; remapped bindings are ignored there.
 */
export function fallbackKeybindings(): { matches(data: string, action: string): boolean } {
  return {
    matches(data: string, action: string): boolean {
      switch (action) {
        case "tui.select.up":
          return data === "\u001b[A";
        case "tui.select.down":
          return data === "\u001b[B";
        case "tui.select.confirm":
          return data === "\r" || data === "\n";
        case "tui.select.cancel":
          // esc (raw + kitty CSI-u form) and ctrl+c, mirroring pi's defaults
          return data === "\u001b" || data === "\u001b[27u" || data === "\u0003";
        default:
          return false;
      }
    },
  };
}

/**
 * Fallback `matchesKey` for hosts without it (dashboard screen close keys).
 * Same coverage as above: raw + kitty-protocol Esc, and the literal "q".
 */
export function fallbackMatchesKey(data: string, key: string): boolean {
  if (key === "escape") return data === "\u001b" || data === "\u001b[27u";
  if (key === "q") return data === "q";
  return false;
}

/** Human-readable reason a command could not render its UI, for notify(). */
export function tuiUnavailableReason(missing: string[]): string {
  const host = detectHost();
  const where = host === "omp" ? "this host (omp)" : "this host";
  return `${where} does not provide the TUI components needed (${missing.join(", ")})`;
}
