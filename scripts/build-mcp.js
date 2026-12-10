#!/usr/bin/env node

const { execFileSync } = require("node:child_process");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { build } = require("esbuild");

execFileSync(
  process.execPath,
  [join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.mcp.json"],
  {
    stdio: "inherit",
  },
);
mkdirSync("dist", { recursive: true });
writeFileSync(join("dist", "package.json"), '{"type":"module"}\n');

// Claude Code plugin installs are plain file copies without node_modules, so
// the MCP entry needs a self-contained bundle (issue #382).
async function bundle() {
  await build({
    entryPoints: [join("dist", "mcp", "index.js")],
    outfile: join("dist", "mcp", "index.bundle.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    // Native optional deps resolve per-platform at runtime; keep them external.
    external: ["@node-llama-cpp/*", "@reflink/*", "better-sqlite3", "sqlite-vec"],
    // ...and any remaining direct .node paths, since esbuild's external is strings-only.
    plugins: [
      {
        name: "external-native",
        setup(build) {
          build.onResolve({ filter: /\.node$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
        },
      },
    ],
    // CJS deps inside the ESM bundle still call require(); restore a real one.
    banner: {
      // Inline to avoid colliding with bundled code that imports createRequire itself.
      js: "const require = (await import('node:module')).createRequire(import.meta.url);",
    },
    logLevel: "silent",
  });
}

bundle().catch((err) => {
  console.error(err.errors ?? err);
  process.exit(1);
});
