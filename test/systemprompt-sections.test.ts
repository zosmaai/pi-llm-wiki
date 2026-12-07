import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWikiExtension } from "../extensions/llm-wiki/extension.js";
import {
  buildVolatileTailMessage,
  WIKI_STATUS_BLOCK,
  WIKI_STATUS_TEXT,
} from "../extensions/llm-wiki/lib/inject.js";

/**
 * Regression tests for issue #348: the wiki-status footer must NOT be
 * injected by returning `systemPrompt` from `before_agent_start`.
 *
 * Since pi 1.5 a returned `systemPrompt` (or `forceSystemPrompt`) REPLACES
 * the whole prompt for the run. Any extension whose handler runs after
 * pi-llm-wiki and contributes to `event.systemPromptOptions.sections` was
 * therefore silently dropped from the model's prompt — its sections still
 * appeared in the transcript, so the loss was invisible. The fix sets the
 * keyed `wiki_status` section instead; pi wraps section values in XML tags
 * keyed by the section name and diffs sections against the transcript.
 *
 * Hosts whose event lacks `systemPromptOptions` (pi < 1.5, oh-my-pi) keep
 * the legacy string-append path, whose idempotency contract (issue #87) is
 * re-pinned here.
 */

type Handler = (event: never, ctx: never) => Promise<unknown>;

/** Load the extension against a fake pi API and return its before_agent_start handler. */
function loadHandler(): Handler {
  const handlers = new Map<string, Handler>();
  const fakePi = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
    },
    registerTool: () => {},
    registerCommand: () => {},
    sendMessage: () => {},
  } as unknown as ExtensionAPI;
  registerWikiExtension(fakePi, () => {});
  const handler = handlers.get("before_agent_start");
  if (!handler) throw new Error("before_agent_start handler was not registered");
  return handler;
}

/** A pi 1.5+ `before_agent_start` event with the given mutable prompt options. */
function makeEvent(
  systemPromptOptions: unknown,
  systemPrompt: string | string[] = "BASE SYSTEM PROMPT",
) {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt: "", // empty prompt → no topic inference, no auto-recall
    get systemPrompt() {
      return systemPrompt;
    },
    systemPromptOptions,
  };
}

/** Render sections the way pi's buildSystemPromptSections does: `<name>\n…\n</name>`. */
function renderSections(sections: Record<string, string>): string {
  return Object.entries(sections)
    .map(([name, content]) => `<${name}>\n${content}\n</${name}>`)
    .join("\n\n");
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `llm-wiki-sections-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpDir, ".llm-wiki"), { recursive: true });
  writeFileSync(join(tmpDir, ".llm-wiki", "config.json"), "{}");
  delete process.env.WIKI_HOME;
  vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("wiki status via prompt sections (issue #348)", () => {
  it("sets the wiki_status section and never returns systemPrompt", async () => {
    const handler = loadHandler();
    const sections: Record<string, string> = {};
    const result = (await handler(makeEvent({ sections }) as never, {} as never)) as
      | { systemPrompt?: string }
      | undefined;

    expect(result?.systemPrompt).toBeUndefined();
    // pi wraps section values in <wiki_status> tags — set the INNER text only.
    expect(sections.wiki_status).toBe(WIKI_STATUS_TEXT);
  });

  it("preserves sections other extensions add after us", async () => {
    const handler = loadHandler();
    // An extension that loaded BEFORE pi-llm-wiki contributed a section.
    const sections: Record<string, string> = { project: "Pre-existing section." };
    const options: { forceSystemPrompt?: string; sections: Record<string, string> } = { sections };

    const result = await handler(makeEvent(options) as never, {} as never);
    expect((result as { systemPrompt?: string } | undefined)?.systemPrompt).toBeUndefined();
    expect(options.forceSystemPrompt).toBeUndefined();

    // pi-emphasis (loads AFTER pi-llm-wiki) contributes its section — the
    // #348 reproduction: with a returned systemPrompt this vanished from the
    // model's prompt while still appearing in the transcript.
    sections.reply_style = "Use a warm, concise tone.";

    const rendered = renderSections(sections);
    expect(rendered).toContain(WIKI_STATUS_TEXT);
    expect(rendered).toContain("Use a warm, concise tone.");
    expect(rendered.split(WIKI_STATUS_TEXT)).toHaveLength(2); // exactly once
  });

  it("is idempotent across aborted/retried runs (issue #87)", async () => {
    const handler = loadHandler();
    const sections: Record<string, string> = {};
    // Three submissions where the prior starts aborted and the same options
    // object carried forward — keyed sections make re-injection a no-op.
    await handler(makeEvent({ sections }) as never, {} as never);
    await handler(makeEvent({ sections }) as never, {} as never);
    await handler(makeEvent({ sections }) as never, {} as never);

    expect(sections.wiki_status).toBe(WIKI_STATUS_TEXT);
    expect(renderSections(sections).split(WIKI_STATUS_TEXT)).toHaveLength(2);
  });

  it("appends the footer when a forced prompt is active (sections ignored)", async () => {
    const handler = loadHandler();
    const sections: Record<string, string> = {};
    const result = (await handler(
      makeEvent({ forceSystemPrompt: "FORCED PROMPT", sections }) as never,
      {} as never,
    )) as { systemPrompt?: string } | undefined;

    // A forced prompt renders as opaque content, so pi ignores sections —
    // the footer must ride on the forced text instead.
    expect(result?.systemPrompt).toBe(`FORCED PROMPT\n\n${WIKI_STATUS_BLOCK}`);
    expect(sections.wiki_status).toBeUndefined();
  });

  it("falls back to the string append when systemPromptOptions is absent", async () => {
    const handler = loadHandler();
    // pi < 1.5 and oh-my-pi events carry no systemPromptOptions.
    const result = (await handler(makeEvent(undefined) as never, {} as never)) as
      | { systemPrompt?: string }
      | undefined;

    expect(result?.systemPrompt).toBe(`BASE SYSTEM PROMPT\n\n${WIKI_STATUS_BLOCK}`);
  });

  it("joins omp's segmented system prompt on the legacy path", async () => {
    const handler = loadHandler();
    // omp hands the handler string[] segments and expects the replacement.
    const result = (await handler(
      makeEvent(undefined, ["SEGMENT A", "SEGMENT B"]) as never,
      {} as never,
    )) as { systemPrompt?: string } | undefined;

    expect(result?.systemPrompt).toBe(`SEGMENT A\n\nSEGMENT B\n\n${WIKI_STATUS_BLOCK}`);
  });

  it("never stacks the footer on the legacy path (carry-forward retry)", async () => {
    const handler = loadHandler();
    let sp = "BASE SYSTEM PROMPT";
    for (let i = 0; i < 3; i++) {
      const result = (await handler(makeEvent(undefined, sp) as never, {} as never)) as
        | { systemPrompt: string }
        | undefined;
      // A carry-forward turn already carries the footer, so the handler
      // no-ops (returns undefined) instead of claiming a change.
      if (result?.systemPrompt) sp = result.systemPrompt;
    }
    expect(sp.split(WIKI_STATUS_BLOCK)).toHaveLength(2); // appears exactly once
  });
});

describe("buildVolatileTailMessage (issue #92)", () => {
  it("drops empty and whitespace-only blocks", () => {
    expect(buildVolatileTailMessage([])).toBeUndefined();
    expect(buildVolatileTailMessage([undefined, "", "   "])).toBeUndefined();
  });

  it("trims, joins surviving blocks, and hides the message", () => {
    const message = buildVolatileTailMessage(["  ## Recall\n1. [[a]]  ", "", "tail"]);
    expect(message).toEqual({
      customType: "wiki-recall-context",
      content: "## Recall\n1. [[a]]\n\ntail",
      display: false,
    });
  });
});
