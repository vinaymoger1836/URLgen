/**
 * Bundles each API entry point into a single self-contained ES module.
 *
 * The production image ships these files and Node — no `node_modules`, no
 * TypeScript toolchain, no package manager. Everything the code imports, the
 * workspace's `@urlgen/shared` sources included, is inlined. That keeps the image
 * small and the attack surface to what actually runs, and it means the image is
 * built from exactly the dependency versions the lockfile pinned at build time.
 *
 *   pnpm --filter @urlgen/api bundle      → apps/api/dist/*.mjs
 */

import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = resolve(root, "dist");

/** Output name → source. Each becomes `dist/<name>.mjs`. */
const ENTRY_POINTS = {
  server: "src/index.ts",
  consumer: "src/consumer/index.ts",
  rescan: "scripts/rescan-links.ts",
  "clickhouse-schema": "scripts/create-clickhouse-schema.ts",
};

/*
 * Several bundled dependencies are CommonJS and call `require` or read
 * `__dirname` at runtime. An ES module has neither, so they are recreated once at
 * the top of each bundle. The names are prefixed to stay clear of anything the
 * bundled code declares itself.
 */
const BANNER = [
  'import { createRequire as __urlgenCreateRequire } from "node:module";',
  'import { fileURLToPath as __urlgenFileURLToPath } from "node:url";',
  'import { dirname as __urlgenDirname } from "node:path";',
  "const require = __urlgenCreateRequire(import.meta.url);",
  "const __filename = __urlgenFileURLToPath(import.meta.url);",
  "const __dirname = __urlgenDirname(__filename);",
].join("\n");

async function main(): Promise<void> {
  await rm(outdir, { recursive: true, force: true });

  await build({
    absWorkingDir: root,
    entryPoints: ENTRY_POINTS,
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    banner: { js: BANNER },
    /* Stack traces point at the TypeScript source; run with --enable-source-maps. */
    sourcemap: "linked",
    /* `pino-pretty` is only ever named as a development log transport and loaded
       by pino at runtime from a string, never imported. Marking it external keeps
       a dev-only package out of the production image's reach entirely. */
    external: ["pino-pretty"],
    legalComments: "none",
    logLevel: "info",
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
