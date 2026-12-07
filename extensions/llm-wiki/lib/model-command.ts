import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Container,
  fallbackKeybindings,
  loadPiTui,
  missingTuiExports,
  type SelectItem,
  type SelectListTheme,
  type TuiComponent,
  type TuiModule,
  tuiUnavailableReason,
} from "./commands-ui.js";
import type { Runtime } from "./runtime.js";
import { parseModelRef, persistTaskModel, type TaskConfig } from "./task-config.js";

/**
 * Model selection surface for the wiki background lane (issue #69, epic #63).
 *
 * The `taskModel` config field (read by `Runtime.resolveModel`) already exists;
 * this module adds the user-facing *surface* to view and set it:
 *   - the `/wiki-model` slash command (interactive picker + scriptable arg),
 *   - a status-bar label of the active task model,
 *   - the per-call override is wired on heavy tools (e.g. `wiki_ingest`).
 *
 * The default is always the session model: when no `taskModel` is configured
 * and no override is passed, background work runs on the current session model.
 *
 * UI note (issue #369): pi-tui components are resolved lazily through
 * `loadPiTui()` inside the async handler — never imported at module top
 * level — so hosts without the package (older omp builds) keep the rest of
 * the extension loadable and this command degrades to a notify instead.
 */

/** A minimal view of a registry model (provider + id, optional display name). */
interface ModelLike {
  provider: string;
  id: string;
  name?: string;
}

/** Words that clear the override and revert to the session model. */
const CLEAR_WORDS = new Set(["session", "default", "reset", "clear", "none", "unset"]);

/** Sentinel value for the "use session model" picker row — not a valid provider/id. */
const SESSION_VALUE = "__session__";

/** Same window size as pi's built-in `/model` picker. */
const MAX_VISIBLE = 10;

/** The status-bar key for the active-model label (so we can update it in place). */
export const MODEL_STATUS_KEY = "llm-wiki-model";

/**
 * Human-readable label for the active background task model. Shows the
 * configured `provider/id` when set, otherwise the session model (with its id
 * when known). Pure — safe to unit test and reuse for the status line.
 */
export function formatActiveModelLabel(config: TaskConfig, sessionModelId?: string): string {
  if (config.taskModel) return `${config.taskModel.provider}/${config.taskModel.id}`;
  return sessionModelId ? `session model (${sessionModelId})` : "session model";
}

/** "provider/id" ref for a model. */
function modelRef(m: ModelLike): string {
  return `${m.provider}/${m.id}`;
}

function buildSelectTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("dim", text),
    scrollInfo: (text) => theme.fg("dim", text),
    noMatch: (text) => theme.fg("muted", text),
  };
}

function buildPickerItems(
  pool: ModelLike[],
  currentRef: string | undefined,
): { items: SelectItem[]; selectedIndex: number } {
  const items: SelectItem[] = [
    {
      value: SESSION_VALUE,
      label: "↩ Use session model (clear override)",
      description: currentRef ? undefined : "current",
    },
  ];
  let selectedIndex = 0;
  for (const m of pool) {
    const ref = modelRef(m);
    const isCurrent = currentRef === ref;
    items.push({
      value: ref,
      label: ref,
      description: isCurrent ? "current" : undefined,
    });
    if (isCurrent) selectedIndex = items.length - 1;
  }
  return { items, selectedIndex };
}

/** Case-insensitive substring on label/value. Not SelectList.setFilter (prefix-on-value). */
function itemMatchesQuery(item: SelectItem, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return item.label.toLowerCase().includes(needle) || item.value.toLowerCase().includes(needle);
}

/**
 * Editor-dock picker; `ui.custom` without overlay replaces the input slot
 * like `/model`. Built from the lazily-resolved TUI module (issue #369):
 * the screen class extends `tui.Container` and renders via `tui.Text` /
 * `tui.Spacer` / `tui.Input` / `tui.SelectList`, so the class is defined
 * inside this factory, after the module resolved.
 */
function makeModelPickerScreen(
  tui: TuiModule,
  title: string,
  items: SelectItem[],
  selectedIndex: number,
  theme: Theme,
  done: (result?: string) => void,
): Container {
  const { Container, Input, SelectList, Spacer, Text } = tui;
  const listTheme = buildSelectTheme(theme);
  const kb = tui.getKeybindings?.() ?? fallbackKeybindings();

  class ModelPickerScreen extends Container {
    private readonly allItems: SelectItem[];
    private list: TuiComponent;
    private search: TuiComponent;
    private closed = false;

    constructor(title: string, items: SelectItem[], selectedIndex: number) {
      super();
      this.allItems = items;
      this.addChild(new Text(title, 0, 0));
      this.addChild(new Spacer(1));
      this.search = new Input();
      this.search.focused = true;
      this.addChild(this.search);
      this.list = this.makeList(items, selectedIndex);
      this.addChild(this.list);
    }

    handleInput(data: string): void {
      if (
        kb.matches(data, "tui.select.up") ||
        kb.matches(data, "tui.select.down") ||
        kb.matches(data, "tui.select.confirm")
      ) {
        this.list.handleInput(data);
        return;
      }
      // tui.select.cancel defaults to escape + ctrl+c and the kitty CSI-u Esc
      // form, so one keybinding check covers every cancel keypath (no hardcoded Esc,
      // so a remapped binding is honored).
      if (kb.matches(data, "tui.select.cancel")) {
        this.finish(undefined);
        return;
      }
      this.search.handleInput(data);
      this.applyFilter();
    }

    private makeList(items: SelectItem[], selectedIndex: number): TuiComponent {
      const list = new SelectList(
        items,
        Math.min(MAX_VISIBLE, Math.max(items.length, 1)),
        listTheme,
      );
      list.setSelectedIndex(selectedIndex);
      list.onSelect = (item: SelectItem) => this.finish(item.value);
      list.onCancel = () => this.finish(undefined);
      return list;
    }

    private applyFilter(): void {
      const filtered = this.allItems.filter((item) =>
        itemMatchesQuery(item, this.search.getValue()),
      );
      const previous = this.list.getSelectedItem()?.value;
      const selectedIndex = Math.max(
        0,
        filtered.findIndex((item: SelectItem) => item.value === previous),
      );
      this.removeChild(this.list);
      this.list = this.makeList(filtered, selectedIndex);
      this.addChild(this.list);
    }

    private finish(result?: string): void {
      if (this.closed) return;
      this.closed = true;
      done(result);
    }
  }

  return new ModelPickerScreen(title, items, selectedIndex) as unknown as Container;
}

/**
 * Register the `/wiki-model` slash command. Lets the user view the active
 * background task model and choose another (or revert to the session model).
 * The choice is persisted to project settings and applied immediately.
 *
 *   /wiki-model                 → interactive picker (lists available models)
 *   /wiki-model provider/id     → set directly (scriptable / no UI needed)
 *   /wiki-model session|clear   → clear the override, use the session model
 */
export function registerWikiModelCommand(pi: ExtensionAPI, runtime: Runtime): void {
  pi.registerCommand("wiki-model", {
    description:
      "View or set the model used for LLM Wiki background tasks (default: session model)",
    handler: async (args, ctx) => {
      runtime.ensureConfig(ctx.cwd);
      const sessionId = (ctx.model as ModelLike | undefined)?.id;

      const apply = (model: { provider: string; id: string } | undefined): void => {
        persistTaskModel(ctx.cwd, model);
        runtime.config = { ...runtime.config, taskModel: model };
        const label = formatActiveModelLabel(runtime.config, sessionId);
        ctx.ui.setStatus(MODEL_STATUS_KEY, `🧠 wiki model: ${label}`);
        ctx.ui.notify(`LLM Wiki: background tasks now use ${label}`, "info");
      };

      const trimmed = args.trim();

      // Explicit clear → session model.
      if (trimmed && CLEAR_WORDS.has(trimmed.toLowerCase())) {
        apply(undefined);
        return;
      }

      // Direct "provider/id" set (works without UI).
      if (trimmed) {
        const ref = parseModelRef(trimmed);
        if (!ref) {
          ctx.ui.notify(
            `LLM Wiki: could not parse "${trimmed}". Use provider/id (e.g. anthropic/claude-haiku) or "session".`,
            "error",
          );
          return;
        }
        const found = ctx.modelRegistry.find(ref.provider, ref.id) as ModelLike | undefined;
        if (!found) {
          ctx.ui.notify(
            `LLM Wiki: model ${ref.provider}/${ref.id} is not in the registry (run /wiki-model with no argument to pick from available models).`,
            "error",
          );
          return;
        }
        apply({ provider: found.provider, id: found.id });
        return;
      }

      // No argument: interactive picker.
      const current = formatActiveModelLabel(runtime.config, sessionId);
      if (!ctx.hasUI) {
        ctx.ui.notify(
          `LLM Wiki: active background model is ${current}. Pass provider/id to change it (no interactive UI here).`,
          "info",
        );
        return;
      }

      if (typeof ctx.ui.custom !== "function") {
        ctx.ui.notify(
          `LLM Wiki: this host does not support the model picker. Pass provider/id (e.g. anthropic/claude-haiku) or "session". Active: ${current}.`,
          "warning",
        );
        return;
      }

      // Lazy TUI resolution (issue #369): hosts without pi-tui degrade here
      // instead of failing at extension load time.
      const tui = await loadPiTui();
      const missing = missingTuiExports(tui, [
        "Container",
        "Input",
        "SelectList",
        "Spacer",
        "Text",
      ]);
      if (tui === null || missing.length > 0) {
        ctx.ui.notify(
          `LLM Wiki: ${tuiUnavailableReason(missing)}. Pass provider/id (e.g. anthropic/claude-haiku) or "session". Active: ${current}.`,
          "warning",
        );
        return;
      }

      const available = (ctx.modelRegistry.getAvailable() as ModelLike[]) ?? [];
      const pool = available.length > 0 ? available : (ctx.modelRegistry.getAll() as ModelLike[]);
      const currentRef = runtime.config.taskModel ? modelRef(runtime.config.taskModel) : undefined;
      const { items, selectedIndex } = buildPickerItems(pool, currentRef);

      const picked = await ctx.ui.custom<string | undefined>((_tui, theme, _keybindings, done) => {
        return makeModelPickerScreen(
          tui,
          `Wiki background model (current: ${current})`,
          items,
          selectedIndex,
          theme,
          done,
        );
      });
      if (picked === undefined) return; // cancelled

      if (picked === SESSION_VALUE) {
        apply(undefined);
        return;
      }
      const ref = parseModelRef(picked);
      if (ref) apply(ref);
    },
  });
}
