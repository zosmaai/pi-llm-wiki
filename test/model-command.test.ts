/**
 * /wiki-model command tests.
 *
 * Scriptable args are covered in model-selection.test.ts. This file drives the
 * no-arg interactive picker the way the terminal would: fake ui.custom runs
 * the factory synchronously, then handleInput() + render() on the screen.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadPiTui } from "../extensions/llm-wiki/lib/commands-ui.js";
import { registerWikiModelCommand } from "../extensions/llm-wiki/lib/model-command.js";
import { loadTaskConfig } from "../extensions/llm-wiki/lib/task-config.js";

type Handler = (args: string, ctx: Record<string, unknown>) => Promise<void>;

interface Screen {
  handleInput(data: string): void;
  render(width: number): string[];
}

interface NotifyCall {
  message: string;
  type?: string;
}

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const KITTY_ESC = "\u001b[27u";
const CTRL_C = "\x03"; // ctrl+c resolves to tui.select.cancel in pi-tui
const BACKSPACE = "\x7f";

const fakeTheme = { fg: (_color: string, text: string) => text };

function captureHandler(): {
  handler: Handler;
  runtime: { ensureConfig: () => void; config: { taskModel?: { provider: string; id: string } } };
} {
  let handler: Handler | undefined;
  const fakePi = {
    registerCommand: (_name: string, descriptor: { handler: Handler }) => {
      handler = descriptor.handler;
    },
  };
  const runtime = {
    ensureConfig: () => {},
    config: {} as { taskModel?: { provider: string; id: string } },
  };
  registerWikiModelCommand(fakePi as never, runtime as never);
  if (!handler) throw new Error("handler was not registered");
  return { handler, runtime };
}

function makeModels(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    provider: "prov",
    id: `m-${String(i).padStart(2, "0")}`,
  }));
}

function makeCtx(opts: {
  cwd: string;
  hasUI?: boolean;
  models?: Array<{ provider: string; id: string }>;
  custom?: boolean;
}) {
  const notifications: NotifyCall[] = [];
  const statuses: string[] = [];
  const screen: { current?: Screen } = {};
  const overlay: { opts?: unknown } = {};
  let selectCalled = false;
  const models = opts.models ?? makeModels(3);

  const ui: Record<string, unknown> = {
    notify: (message: string, type?: string) => {
      notifications.push({ message, type });
    },
    setStatus: (_key: string, value: string) => {
      statuses.push(value);
    },
    select: async () => {
      selectCalled = true;
      return undefined;
    },
  };

  if (opts.custom !== false) {
    ui.custom = (
      factory: (tui: unknown, theme: unknown, kb: unknown, done: (r?: unknown) => void) => unknown,
      customOpts?: unknown,
    ) =>
      new Promise((resolve) => {
        overlay.opts = customOpts;
        screen.current = factory(null, fakeTheme, null, resolve) as Screen;
      });
  }

  return {
    ctx: {
      cwd: opts.cwd,
      hasUI: opts.hasUI ?? true,
      model: { provider: "session-prov", id: "session-model" },
      modelRegistry: {
        getAvailable: () => models,
        getAll: () => models,
        find: (p: string, i: string) => models.find((m) => m.provider === p && m.id === i),
      },
      ui,
    },
    notifications,
    statuses,
    screen,
    overlay,
    get selectCalled() {
      return selectCalled;
    },
  };
}

function tick() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

describe("/wiki-model interactive picker", () => {
  beforeAll(async () => {
    // Warm the lazy pi-tui resolver (issue #369): the handler awaits
    // loadPiTui() before opening ui.custom; a pre-resolved cache keeps the
    // single-tick drive pattern below valid.
    await loadPiTui();
  });
  let handler: Handler;
  let runtime: { config: { taskModel?: { provider: string; id: string } } };
  const dirs: string[] = [];
  let priorAgentDir: string | undefined;

  beforeEach(() => {
    const cap = captureHandler();
    handler = cap.handler;
    runtime = cap.runtime;
    const agentTmp = mkdtempSync(join(tmpdir(), "wiki-model-agent-"));
    dirs.push(agentTmp);
    priorAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(agentTmp, "agent-home");
  });

  afterEach(() => {
    // biome-ignore lint/performance/noDelete: must truly unset; assigning undefined sets the string "undefined" in Node
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  function project(tag: string) {
    const tmp = mkdtempSync(join(tmpdir(), `wiki-model-${tag}-`));
    dirs.push(tmp);
    mkdirSync(join(tmp, ".pi"), { recursive: true });
    return tmp;
  }

  it("notifies when hasUI is false and does not open a picker", async () => {
    const tmp = project("no-ui");
    const h = makeCtx({ cwd: tmp, hasUI: false });
    await handler("", h.ctx);
    expect(h.screen.current).toBeUndefined();
    expect(h.selectCalled).toBe(false);
    expect(
      h.notifications.some((n) => n.type === "info" && /no interactive UI/i.test(n.message)),
    ).toBe(true);
  });

  it("warns when ui.custom is missing", async () => {
    const tmp = project("no-custom");
    const h = makeCtx({ cwd: tmp, custom: false });
    await handler("", h.ctx);
    expect(h.selectCalled).toBe(false);
    expect(
      h.notifications.some(
        (n) => n.type === "warning" && /does not support the model picker/i.test(n.message),
      ),
    ).toBe(true);
  });

  it("opens a custom picker in the editor dock, not ui.select or an overlay", async () => {
    const tmp = project("custom");
    const h = makeCtx({ cwd: tmp, models: makeModels(30) });
    const pending = handler("", h.ctx);
    await tick();
    expect(h.selectCalled).toBe(false);
    expect(h.overlay.opts).toBeUndefined();
    expect(h.screen.current).toBeDefined();
    h.screen.current!.handleInput(ESC);
    await pending;
  });

  it("windows a long registry so the highlight stays on screen", async () => {
    const tmp = project("window");
    const models = makeModels(30);
    runtime.config = { taskModel: { provider: "prov", id: "m-00" } };
    const h = makeCtx({ cwd: tmp, models });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;

    const initial = screen.render(80);
    expect(initial.length).toBeLessThan(20);
    expect(initial.join("\n")).toMatch(/\(\d+\/31\)/);
    expect(initial.join("\n")).toContain("→ ");
    expect(initial.join("\n")).toContain("prov/m-00");
    expect(initial.join("\n")).toContain("current");

    for (let i = 0; i < 15; i++) screen.handleInput(DOWN);
    const after = screen.render(80);
    expect(after.length).toBeLessThan(20);
    expect(after.join("\n")).toContain("→ ");
    expect(after.join("\n")).toContain("prov/m-15");

    screen.handleInput(ESC);
    await pending;
  });

  it("persists the selected model on Enter", async () => {
    const tmp = project("pick");
    const h = makeCtx({ cwd: tmp, models: makeModels(5) });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput(DOWN); // session row → first model
    screen.handleInput(ENTER);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toEqual({ provider: "prov", id: "m-00" });
  });

  it("does not persist when cancelled with Esc", async () => {
    const tmp = project("esc");
    const h = makeCtx({ cwd: tmp, models: makeModels(5) });
    const pending = handler("", h.ctx);
    await tick();
    h.screen.current!.handleInput(ESC);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toBeUndefined();
  });

  it("cancels on Escape under the kitty keyboard protocol (CSI-u form)", async () => {
    const tmp = project("kitty");
    const h = makeCtx({ cwd: tmp, models: makeModels(5) });
    const pending = handler("", h.ctx);
    await tick();
    h.screen.current!.handleInput(KITTY_ESC);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toBeUndefined();
  });

  const namedModels = [
    { provider: "anthropic", id: "claude-haiku" },
    { provider: "anthropic", id: "claude-sonnet" },
    { provider: "openai", id: "gpt-4" },
  ];

  it("shows a visible search line above the list", async () => {
    const tmp = project("search-line");
    const h = makeCtx({ cwd: tmp, models: makeModels(5) });
    const pending = handler("", h.ctx);
    await tick();
    const text = h.screen.current!.render(80).join("\n");
    expect(text).toContain(">");
    expect(text).toContain("prov/m-00");
    h.screen.current!.handleInput(ESC);
    await pending;
  });

  it("filters by substring on label/value so haiku matches anthropic/claude-haiku", async () => {
    const tmp = project("substring");
    const h = makeCtx({ cwd: tmp, models: namedModels });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("haiku");
    const text = screen.render(80).join("\n");
    expect(text).toContain("anthropic/claude-haiku");
    expect(text).not.toContain("claude-sonnet");
    expect(text).not.toContain("openai/gpt-4");
    expect(text).not.toContain("Use session model");
    screen.handleInput(ESC);
    await pending;
  });

  it("restores the full list when the query is cleared", async () => {
    const tmp = project("restore");
    const h = makeCtx({ cwd: tmp, models: namedModels });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("haiku");
    expect(screen.render(80).join("\n")).not.toContain("claude-sonnet");
    for (let i = 0; i < 5; i++) screen.handleInput(BACKSPACE);
    const text = screen.render(80).join("\n");
    expect(text).toContain("anthropic/claude-haiku");
    expect(text).toContain("anthropic/claude-sonnet");
    expect(text).toContain("openai/gpt-4");
    expect(text).toContain("Use session model");
    screen.handleInput(ESC);
    await pending;
  });

  it("shows SelectList no-match when nothing matches", async () => {
    const tmp = project("nomatch");
    const h = makeCtx({ cwd: tmp, models: makeModels(5) });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("zzz-no-such-model");
    const text = screen.render(80).join("\n");
    expect(text).toMatch(/no matching/i);
    expect(text).not.toContain("prov/m-00");
    screen.handleInput(ESC);
    await pending;
  });

  it("keeps the session row when the query matches its label", async () => {
    const tmp = project("session-label");
    const h = makeCtx({ cwd: tmp, models: makeModels(3) });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("override");
    const text = screen.render(80).join("\n");
    expect(text).toContain("Use session model");
    expect(text).not.toContain("prov/m-00");
    screen.handleInput(ESC);
    await pending;
  });

  it("cancels with Esc even when a filter is active", async () => {
    const tmp = project("esc-filter");
    const h = makeCtx({ cwd: tmp, models: namedModels });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("haiku");
    screen.handleInput(ESC);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toBeUndefined();
  });

  it("selects the filtered model on Enter without arrow-paging", async () => {
    const tmp = project("filter-enter");
    const h = makeCtx({ cwd: tmp, models: namedModels });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput("haiku");
    screen.handleInput(ENTER);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toEqual({ provider: "anthropic", id: "claude-haiku" });
  });

  it("cancels with ctrl+c via the keybinding path", async () => {
    const tmp = project("ctrl-c");
    const h = makeCtx({ cwd: tmp, models: namedModels });
    const pending = handler("", h.ctx);
    await tick();
    const screen = h.screen.current!;
    screen.handleInput(CTRL_C);
    await pending;
    expect(loadTaskConfig(tmp).taskModel).toBeUndefined();
  });
});
