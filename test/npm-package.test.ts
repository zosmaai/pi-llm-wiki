import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rootDir } from "./helpers.js";

describe("npm package boundary", () => {
  it("packs the runnable MCP server and Claude assets", () => {
    execFileSync("pnpm", ["build:mcp"], { cwd: rootDir, stdio: "ignore" });
    const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: rootDir,
      encoding: "utf8",
    });
    const report = JSON.parse(output) as Array<{ files: Array<{ path: string }> }>;
    const packed = new Set(report[0].files.map(({ path }) => path.replaceAll("\\", "/")));
    for (const required of [
      "dist/mcp/index.js",
      "dist/mcp/index.bundle.mjs",
      "dist/package.json",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      ".claude-plugin/.mcp.json",
      ".claude-plugin/hooks/hooks.json",
      "scripts/claude-session-start.mjs",
      "scripts/guard-llm-wiki-edit.mjs",
      "hosts/codex.config.toml.example",
    ]) {
      expect(packed, required).toContain(required);
    }
  }, 60_000);

  it("boots the MCP server from a plugin copy without node_modules (issue #382)", () => {
    execFileSync("pnpm", ["build:mcp"], { cwd: rootDir, stdio: "ignore" });
    // Claude Code copies the plugin without node_modules; simulate that.
    const copy = mkdtempSync(join(tmpdir(), "llm-wiki-plugin-"));
    try {
      for (const dir of ["dist", ".claude-plugin"]) {
        cpSync(join(rootDir, dir), join(copy, dir), { recursive: true });
      }
      const mcp = JSON.parse(
        execFileSync("cat", [join(copy, ".claude-plugin", ".mcp.json")], { encoding: "utf8" }),
      );
      const server = mcp.mcpServers["llm-wiki"] as { command: string; args: string[] };
      const entry = server.args[0].replace(/\$\{CLAUDE_PLUGIN_ROOT\}/, copy);
      const init = `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      })}\n`;
      const stdout = execFileSync(server.command, [entry], {
        cwd: copy,
        input: init,
        encoding: "utf8",
        timeout: 20_000,
      });
      const response = JSON.parse(stdout.trim().split("\n")[0]);
      expect(response.result.serverInfo.name).toBe("llm-wiki");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }, 60_000);
});
