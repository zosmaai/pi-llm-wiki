import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readFile, rootDir } from "./helpers.js";

function readProductionFiles(directory: string): string[] {
  const contents: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", "coverage"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) contents.push(...readProductionFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) contents.push(readFile(path));
  }
  return contents;
}

describe("package structure", () => {
  it("should have a valid package.json with pi manifest", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    expect(pkg.name).toBe("@zosmaai/pi-llm-wiki");
    expect(pkg.keywords).toContain("pi-package");
    expect(pkg.pi.extensions).toContain("./extensions");
    expect(pkg.pi.skills).toContain("./skills");
    expect(pkg.pi.prompts).toContain("./prompts");
    expect(pkg.peerDependencies).toBeDefined();
    // The pi host was rebranded from @mariozechner/* to @earendil-works/* and
    // the CVE-2026-54328 fix only exists at >=0.78.1 in the new scope (issue #212).
    expect(pkg.peerDependencies["@earendil-works/pi-coding-agent"]).toBe(">=0.78.1");
    // Host-provided packages must resolve to the host's single copies rather
    // than nested duplicates (issue #282).
    expect(pkg.peerDependencies["@earendil-works/pi-tui"]).toBe("*");
    expect(pkg.peerDependencies.typebox).toBe("*");
    expect(pkg.dependencies["@earendil-works/pi-tui"]).toBeUndefined();
    expect(pkg.dependencies.typebox).toBeUndefined();

    expect(pkg.engines.node).toBe(">=22.0.0");
    // @tobilu/qmd is optional (issue #264): its native subtree
    // (better-sqlite3@12) fails to install without GitHub access or C++ build
    // tools, so a hard dependency made the whole package uninstallable there.
    // qmd-store.ts loads it lazily; QMD degrades where it is absent.
    expect(pkg.dependencies["@tobilu/qmd"]).toBeUndefined();
    expect(pkg.optionalDependencies["@tobilu/qmd"]).toBe("2.9.0");
    expect(pkg.pnpm.onlyBuiltDependencies).toEqual([
      "better-sqlite3",
      "node-llama-cpp",
      "sqlite-vec",
    ]);
  });

  // @tobilu/qmd pins @modelcontextprotocol/server, zod and node-llama-cpp at
  // exact versions, and @earendil-works/pi-coding-agent pins undici at an exact
  // version, so a vulnerable release keeps resolving for every consumer install
  // no matter which ranges we declare. npm honours `overrides` only from the
  // root package, so re-pinning the patched versions is ours to maintain (issues
  // #321, #371). tar and cross-spawn arrive via cmake-js inside the
  // node-llama-cpp subtree of @tobilu/qmd.
  //
  // minimatch, dompurify and @modelcontextprotocol/sdk were added by the
  // Dependabot alerts sweep. @earendil-works/pi-coding-agent pins minimatch at
  // the exact 11.0.9, so only an override moves it off the advisory;
  // @zenuml/core (via mermaid-cli) holds a stale dompurify 3.4.15 resolution
  // even though its ^3.3.1 range allows the patch; and the legacy
  // @modelcontextprotocol/sdk reaches us as an optional peer of @google/genai
  // inside the pi host, which is already at its latest release, so there is no
  // upstream upgrade lever. css-what 6.2.2 carries three moderate CVEs fixed
  // only in 8.1.0, and css-select@5 (via node-html-markdown) has no 6.x fix.
  // domutils 3.2.2 carries two high advisories (GHSA-42h4-gpjh-8xhf, the
  // getFeed() entity-expansion one, and GHSA-67qx-9g9r-35qr) fixed only in
  // 4.1.0; css-select@5 declares ^3.0.1, so the jump is ours to make. It is
  // safe because css-select uses domutils only as its default adapter
  // (opts.adapter ?? DomUtils) and node-html-parser always injects its own
  // matcher, which is where isTag — the one export domutils 4 dropped — is
  // actually read from.
  it("pins patched versions of vulnerable transitive dependencies (issue #321)", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    expect(pkg.pnpm.overrides).toEqual({
      undici: "8.12.3",
      "css-what": "^8.1.0",
      domutils: "^4.1.0",
      zod: "^4.6.7",
      "@modelcontextprotocol/server": "2.6.0",
      "simple-git": "4.0.2",
      "@simple-git/argv-parser": "2.0.1",
      tar: "^8.1.5",
      "cross-spawn": "^7.1.2",
      minimatch: "11.0.11",
      dompurify: "3.5.1",
      "@modelcontextprotocol/sdk": "1.32.2",
    });
  });

  it("keeps Claude plugin and marketplace metadata aligned with the package", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json"))) as {
      name: string;
      version: string;
      files: string[];
    };
    const plugin = JSON.parse(readFile(join(rootDir, ".claude-plugin", "plugin.json")));
    const marketplace = JSON.parse(readFile(join(rootDir, ".claude-plugin", "marketplace.json")));
    expect(plugin.version).toBe(pkg.version);
    // Claude Code resolves these relative to the plugin root (issue #382).
    expect(existsSync(join(rootDir, plugin.mcpServers))).toBe(true);
    expect(existsSync(join(rootDir, plugin.hooks))).toBe(true);
    for (const path of [
      ".claude-plugin",
      "hosts",
      "scripts/claude-session-start.mjs",
      "scripts/guard-llm-wiki-edit.mjs",
    ]) {
      expect(pkg.files).toContain(path);
    }
    expect(marketplace.plugins).toContainEqual({
      name: "llm-wiki",
      displayName: "LLM Wiki",
      description:
        "A self-maintaining, Obsidian-compatible LLM wiki with MCP tools and Claude guardrails.",
      source: { source: "npm", package: pkg.name },
      category: "productivity",
      keywords: ["wiki", "memory", "mcp", "knowledge-base"],
    });
  });

  // oh-my-pi reads `package.json#omp` first and only falls back to `#pi`
  // (its extensibility/plugins/loader.ts: `pluginPkg.omp || pluginPkg.pi`),
  // and its marketplace docs name `omp.extensions` explicitly.
  //
  // pi expands a directory entry to its sub-extensions; oh-my-pi does that for
  // installed plugins but `omp -e <package-root>` imports the manifest entry
  // verbatim and fails on a directory. Naming the entry file works on every
  // route, so `omp.extensions` points at the module, not at `./extensions`.
  it("declares a directly loadable extension entry point for oh-my-pi", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    expect(pkg.omp.extensions).toHaveLength(1);
    const entry = pkg.omp.extensions[0];
    expect(entry).toMatch(/^\.\/extensions\//);
    expect(existsSync(join(rootDir, entry))).toBe(true);

    expect(pkg.keywords).toContain("omp-plugin");
    // The host resolves its own bundled packages for this extension, so an
    // `@oh-my-pi/pi-coding-agent` peer would be inert — and this repo sets
    // pnpm `autoInstallPeers`, which would drag the whole host tree into
    // pnpm-lock.yaml and break `pnpm install --frozen-lockfile` in CI.
    expect(pkg.peerDependencies["@oh-my-pi/pi-coding-agent"]).toBeUndefined();
  });

  // pi finds slash-command templates through `pi.prompts`; oh-my-pi has no
  // such manifest key and only turns `<package>/commands/*.md` into `/name`
  // commands (`prompts/` lands in the `/prompts:` menu instead). `commands/`
  // is generated by scripts/build-commands.js and committed, so it must stay
  // byte-identical to its source.
  it("mirrors every prompt template into commands/ for oh-my-pi", () => {
    const promptNames = readdirSync(join(rootDir, "prompts"))
      .filter((name) => name.endsWith(".md"))
      .sort();
    const commandNames = readdirSync(join(rootDir, "commands"))
      .filter((name) => name.endsWith(".md"))
      .sort();
    expect(commandNames).toEqual(promptNames);
    for (const name of promptNames) {
      expect(readFile(join(rootDir, "commands", name))).toBe(
        readFile(join(rootDir, "prompts", name)),
      );
    }

    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    expect(pkg.files).toContain("commands");
    expect(pkg.scripts.prepack).toContain("build-commands");
  });

  it("should have a SKILL.md with valid frontmatter and schema content", () => {
    const skillPath = join(rootDir, "skills", "llm-wiki", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const content = readFile(skillPath);
    expect(content).toContain("name: llm-wiki");
    expect(content).toContain("## Golden Rules");
    expect(content).toContain("RAW IS IMMUTABLE");
    expect(content).toContain("## Workflows");
    expect(content).toContain("wiki_ingest");
    expect(content).toContain("Obsidian Integration");
    expect(content).toContain("Personal Wiki");
    expect(content).toContain("Company Wiki");
  });

  it("should have all prompt templates with frontmatter", () => {
    const prompts = [
      "wiki-init.md",
      "wiki-ingest.md",
      "wiki-query.md",
      "wiki-lint.md",
      "wiki-discover.md",
      "wiki-run.md",
      "wiki-status.md",
      "wiki-digest.md",
      "wiki-retro.md",
    ];
    for (const prompt of prompts) {
      const path = join(rootDir, "prompts", prompt);
      expect(existsSync(path)).toBe(true);
      const content = readFile(path);
      expect(content).toContain("description:");
      expect(content).toContain("argument-hint:");
      expect(content).toContain("section: LLM Wiki");
      expect(content).toContain("topLevelCli: true");
    }
  });

  // pi's parseFrontmatter() uses yaml.parse and throws on an unquoted
  // colon-space, which surfaces as "[Prompt conflicts]" and drops the template.
  it("parses every prompt frontmatter the way pi does", () => {
    const prompts = readdirSync(join(rootDir, "prompts")).filter((name) => name.endsWith(".md"));
    expect(prompts.length).toBeGreaterThan(0);
    for (const name of prompts) {
      const content = readFile(join(rootDir, "prompts", name));
      const match = content.match(/^---\n([\s\S]*?)\n---/);
      expect(match, name).not.toBeNull();
      let frontmatter: unknown;
      try {
        frontmatter = parse(match?.[1] ?? "");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${name}: ${message.split("\n")[0]}`);
      }
      expect(frontmatter, name).toEqual(
        expect.objectContaining({
          description: expect.any(String),
        }),
      );
      const description = (frontmatter as { description: string }).description;
      expect(description.length, name).toBeGreaterThan(0);
    }

    const wikiRun = parse(
      readFile(join(rootDir, "prompts", "wiki-run.md")).match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "",
    ) as { description: string };
    expect(wikiRun.description).toBe(
      "Run the full wiki cycle: discover → ingest → lint. Optionally schedule for auto-updates.",
    );
  });

  it("should include prompt arguments in templates that accept them", () => {
    const promptsWithArgs = [
      "wiki-init.md",
      "wiki-ingest.md",
      "wiki-query.md",
      "wiki-lint.md",
      "wiki-discover.md",
      "wiki-run.md",
      "wiki-digest.md",
    ];
    for (const prompt of promptsWithArgs) {
      const content = readFile(join(rootDir, "prompts", prompt));
      expect(content).toContain("$ARGUMENTS");
    }

    const query = readFile(join(rootDir, "prompts", "wiki-query.md"));
    expect(query).toContain("## User Question");
    expect(query).toContain("$ARGUMENTS");
  });

  it("should have all wiki template files", () => {
    const t = join(rootDir, "skills", "llm-wiki", "templates");
    expect(existsSync(join(t, "INDEX.md"))).toBe(true);
    expect(existsSync(join(t, "LOG.md"))).toBe(true);
    expect(existsSync(join(t, "DASHBOARD.md"))).toBe(true);
    expect(existsSync(join(t, "config.yaml"))).toBe(true);
    expect(existsSync(join(t, "pages", "entity.md"))).toBe(true);
    expect(existsSync(join(t, "pages", "concept.md"))).toBe(true);
    expect(existsSync(join(t, "pages", "source.md"))).toBe(true);
    expect(existsSync(join(t, "pages", "synthesis.md"))).toBe(true);
  });

  it("should keep MarkItDown timeout configurable and avoid PDF byte fallbacks", () => {
    const sourcePacketPath = join(rootDir, "extensions", "llm-wiki", "lib", "source-packet.ts");
    const sourceExtractorsPath = join(
      rootDir,
      "extensions",
      "llm-wiki",
      "lib",
      "source-extractors.ts",
    );
    expect(existsSync(sourcePacketPath)).toBe(true);
    expect(existsSync(sourceExtractorsPath)).toBe(true);

    const sourcePacket = readFile(sourcePacketPath);
    const sourceExtractors = readFile(sourceExtractorsPath);
    expect(sourcePacket).toContain("captureSource");
    expect(sourcePacket).toContain("fileExtractorFor");
    expect(sourcePacket).toContain("extractUrlContent");
    expect(sourceExtractors).toContain("WIKI_MARKITDOWN_TIMEOUT_MS");
    expect(sourceExtractors).toContain("DEFAULT_MARKITDOWN_TIMEOUT_MS = 180_000");
    expect(sourceExtractors).toContain("URL_EXTRACTORS");
    expect(sourceExtractors).toContain("matches: isPdfUrl");
    expect(sourceExtractors).toContain("looksLikePdf(curlExtracted)");
    expect(sourceExtractors).toContain("pdfExtractionFailureMessage");
  });

  it("should document opt-in trajectory workflow in docs/api.md (issue #80, criterion #7)", () => {
    const api = readFile(join(rootDir, "docs", "api.md"));
    expect(api).toContain("wiki_capture_trajectory");
    expect(api).toContain("wiki_retro");
    expect(api).toContain("wiki_observe");
    expect(api).toContain("opt-in");
    expect(api).toContain("off by default");
    expect(api).toContain("working-memory");
  });

  it("has no obsolete YAML or wikilink scanners", () => {
    const utils = readFile(join(rootDir, "extensions/llm-wiki/lib/utils.ts"));
    expect(utils).not.toContain("parseFrontmatter(");
    expect(utils).not.toContain("findWikiPages(");
    expect(utils).not.toContain("extractWikilinks(");
  });

  it("routes every authoritative writer through strict vault validation", () => {
    const files = [
      "source-packet.ts",
      "ingest-worker.ts",
      "observation.ts",
      "retro.ts",
      "trajectory.ts",
      "metadata.ts",
      "embeddings.ts",
    ];
    for (const file of files) {
      const source = readFile(join(rootDir, "extensions/llm-wiki/lib", file));
      expect(source, file).toContain("assertWritableVault");
    }
  });

  it("keeps Foundation free of later-phase operation surfaces", () => {
    const source = [join(rootDir, "extensions"), join(rootDir, "mcp")]
      .flatMap(readProductionFiles)
      .join("\n");
    for (const forbidden of [
      "wiki_okf_import",
      "wiki_okf_export",
      "wiki_okf_migrate",
      "transaction journal",
      "trust factor",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it("should have a comprehensive README with install instructions", () => {
    const readme = readFile(join(rootDir, "README.md"));
    expect(readme).toContain("@zosmaai/pi-llm-wiki");
    expect(readme).toContain("pi install npm:@zosmaai/pi-llm-wiki");
    expect(readme).toContain("Karpathy");
    expect(readme).toContain("Obsidian");
  });

  it("documents validated QMD indexing (phase 2)", () => {
    for (const path of ["README.md", "docs/api.md", "docs/architecture.md", "docs/commands.md"]) {
      const content = readFile(join(rootDir, path));
      expect(content, path).toContain("wiki_reindex");
      expect(content, path).toContain("meta/qmd");
    }
    expect(readFile(join(rootDir, "docs/api.md"))).toContain('components: ["lexical", "vectors"]');
    expect(readFile(join(rootDir, "docs/architecture.md"))).toContain("generated and rebuildable");
  });

  it("documents the runnable MCP entry point in every README (issue #129)", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    // The manifest command is the one test/mcp-package.test.ts actually spawns,
    // so tying the docs to it keeps every README pointed at runnable JavaScript
    // rather than at mcp/, which ships only TypeScript.
    const entry = (pkg.pi.mcpservers["llm-wiki"] as string).replace(/^node\s+\.\//, "");
    expect(entry).toBe("dist/mcp/index.js");

    const documented = /@zosmaai\/pi-llm-wiki\/\S*mcp\/index\.js/g;
    const english = readFile(join(rootDir, "README.md"));
    expect([...english.matchAll(documented)].length).toBeGreaterThan(0);

    const readmes = readdirSync(rootDir).filter((name) => /^README(\.[a-z]{2})?\.md$/.test(name));
    for (const name of readmes) {
      for (const [path] of readFile(join(rootDir, name)).matchAll(documented)) {
        expect(path, `${name} documents a path that ships no JavaScript`).toContain(entry);
      }
    }
  });

  // The consumer-facing override block exists in three places: pnpm.overrides,
  // test/fixtures/consumer-audit/package.json (which the consumer-audit CI job
  // installs into), and docs/dependency-security.md. One map, three copies —
  // keep the fixture identical to what the repo ships (issue #321).
  it("keeps the consumer audit fixture overrides equal to pnpm.overrides", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    const fixture = JSON.parse(
      readFile(join(rootDir, "test", "fixtures", "consumer-audit", "package.json")),
    );
    expect(fixture.overrides).toEqual(pkg.pnpm.overrides);
    expect(fixture.private).toBe(true);
    expect(fixture.name).toBe("pi-llm-wiki-consumer-audit");
  });

  // docs/dependency-security.md is the remediation consumers copy. If an
  // override key or version changes in package.json and the doc is not updated,
  // the documented fix is wrong, so compare the quoted JSON `"key": "version"`
  // pairs for every key in pnpm.overrides (issue #321).
  it("documents every pnpm.overrides entry in docs/dependency-security.md", () => {
    const pkg = JSON.parse(readFile(join(rootDir, "package.json")));
    const overrides = pkg.pnpm.overrides as Record<string, string>;
    const doc = readFile(join(rootDir, "docs", "dependency-security.md"));
    expect(doc.split("\n")[0]).toBe("# Dependency Security");
    for (const [key, version] of Object.entries(overrides)) {
      expect(doc, `${key}: ${version}`).toContain(`"${key}": "${version}"`);
    }
    expect(doc).toContain("npm install-scripts approve");
    expect(doc).toContain("npm audit fix --force");
  });
});

// ─── SKILL.md Frontmatter Validation ────────────────────

describe("skill frontmatter validation", () => {
  const skillPath = join(rootDir, "skills", "llm-wiki", "SKILL.md");

  it("should have name matching directory, lowercase with hyphens only", () => {
    const content = readFile(skillPath);
    const match = content.match(/^---\n([\s\S]*?)\n---/) as RegExpMatchArray | null;
    expect(match).not.toBeNull();
    const frontmatter = match![1];
    expect(frontmatter).toContain("name: llm-wiki");

    const nameMatch = frontmatter.match(/name:\s*(\S+)/);
    expect(nameMatch).not.toBeNull();
    const name = nameMatch![1];
    expect(name).toMatch(/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).not.toContain("--");
    expect(name).not.toMatch(/^-|-$/);
  });

  it("should contain the agent working-memory decision table (issue #80, criterion #7)", () => {
    const content = readFile(skillPath);
    expect(content).toContain("When to use which memory tool");
    expect(content).toContain("wiki_capture_trajectory");
    expect(content).toContain("wiki_retro");
    expect(content).toContain("wiki_observe");
    expect(content).toContain("replayable");
    expect(content).toContain("prose **insight");
  });

  it("should have a description under 1024 characters", () => {
    const content = readFile(skillPath);
    const match = content.match(/^---\n([\s\S]*?)\n---/) as RegExpMatchArray | null;
    expect(match).not.toBeNull();
    const descMatch = match![1].match(/description:\s*(.+)/);
    expect(descMatch).not.toBeNull();
    expect(descMatch![1].length).toBeLessThanOrEqual(1024);
  });
});
