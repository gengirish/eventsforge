#!/usr/bin/env node
/**
 * Copy the zxing decoder binary out of `node_modules` and into `public/`.
 *
 * ── Why this file exists at all ──────────────────────────────────────────────
 *
 * `zxing-wasm` loads its decoder from a CDN by default. For a door scanner that is a bug, not
 * a convenience: the first scan of the evening would need the internet, in the one building
 * where there is none. `use-qr-camera.ts` therefore points `locateFile` at `/zxing_reader.wasm`
 * on our own origin, where the service worker can cache it like any other asset.
 *
 * ── Why it is copied rather than committed ───────────────────────────────────
 *
 * The obvious alternative is to check the 940 KB binary into git. That works right up until
 * someone bumps `zxing-wasm` and the committed wasm no longer matches the JS glue that loads
 * it — an ABI mismatch whose symptom is a scanner that decodes nothing, discovered at a venue.
 * Copying from the installed package makes that mismatch structurally impossible: the binary
 * is whatever the lockfile resolved, always.
 *
 * Runs from `postinstall` and again from `build`. Unlike the maintenance scripts in this
 * directory it writes without `--execute` — it is a build step, and its only output is a file
 * git ignores.
 */

import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// zxing-wasm's `exports` map deliberately hides both package.json and the raw .wasm, so
// neither can be resolved directly. Locate the package root from an entry point that *is*
// exported, then reach in from there.
const entry = require.resolve("zxing-wasm/reader");
const marker = `${sep}zxing-wasm${sep}`;
const pkgRoot = entry.slice(0, entry.lastIndexOf(marker) + marker.length - 1);

const version = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version;

const source = join(pkgRoot, "dist", "reader", "zxing_reader.wasm");
if (!existsSync(source)) {
  // A layout change upstream must fail loudly here. The alternative is a build that succeeds
  // and a scanner that decodes nothing, discovered at a venue.
  console.error(
    `zxing-wasm ${version} does not ship dist/reader/zxing_reader.wasm at ${source}.\n` +
      `The package layout changed — update scripts/sync-zxing-wasm.mjs before shipping.`
  );
  process.exit(1);
}

const target = join(root, "public", "zxing_reader.wasm");

mkdirSync(join(root, "public"), { recursive: true });
copyFileSync(source, target);
// Read back by nothing in the app; it exists so `git status` and a deployed build can be
// asked which decoder version is actually being served.
writeFileSync(join(root, "public", "zxing-version.txt"), `${version}\n`);

console.log(`zxing-wasm ${version} → public/zxing_reader.wasm`);
