#!/usr/bin/env node
// npm run test:e2e -- --base-url <url> --dataset <name> [--profile <cli-profile>]
//                     [--storage-state <file>] [--latency-out <file>] [playwright args...]
//
// --latency-out records per-drawer browser timings (JSON lines), truncating the
// file first, and defaults to one worker so the numbers are single-user.
// AppKit caches query results for an hour: restart the app first for cold-path
// numbers.
//
// Auth to a deployed app, pick one:
//   --profile <name>        mint the user's OAuth token with `databricks auth token`
//                           and send it as a bearer header to the app's origin only
//                           (no browser login). Minted once: ~1 h lifetime, so a
//                           longer run will start failing with 401s.
//   --storage-state <file>  reuse a logged-in browser state, e.g. saved once with
//                           `npx playwright open --save-storage=<file> <url>`
// Neither is needed for a local `npm run dev` on http://localhost:8000.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const USAGE =
  "usage: npm run test:e2e -- --base-url <url> --dataset <name> [--profile p | --storage-state f] [--latency-out f]";
const args = process.argv.slice(2);
// Accepts `--flag value` and `--flag=value`; a flag with no value is an error.
const take = (flag) => {
  const i = args.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (i === -1) return undefined;
  const eq = args[i].indexOf("=");
  const v = eq !== -1 ? args[i].slice(eq + 1) : args[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`${flag} needs a value\n${USAGE}`);
    process.exit(2);
  }
  args.splice(i, eq !== -1 ? 1 : 2);
  return v;
};
const env = { ...process.env };
const baseUrl = take("--base-url");
if (!baseUrl) {
  console.error(USAGE);
  process.exit(2);
}
env.E2E_BASE_URL = baseUrl.replace(/\/+$/, "");
env.E2E_DATASET = take("--dataset") ?? env.E2E_DATASET;
// No fixtures means every test would skip and the run would look green.
const fixturesFile = new URL("../fixtures/test_entities.json", import.meta.url);
const datasets = existsSync(fixturesFile) ? JSON.parse(readFileSync(fixturesFile, "utf8")).datasets ?? {} : {};
if (!env.E2E_DATASET || !datasets[env.E2E_DATASET]?.entities?.length) {
  console.error(
    `no fixtures for dataset "${env.E2E_DATASET ?? ""}" in tests/fixtures/test_entities.json` +
      ` (have: ${Object.keys(datasets).join(", ") || "none"}).\n` +
      "Generate them: python3 scripts/perf/find_fixtures.py --dataset <name> -p <profile> --catalog <c> --schema <s> --warehouse-id <id>",
  );
  process.exit(2);
}
const latencyOut = take("--latency-out");
const storage = take("--storage-state");
if (storage) env.E2E_STORAGE_STATE = storage;
const profile = take("--profile");
if (profile) {
  const out = execFileSync("databricks", ["auth", "token", "-p", profile, "-o", "json"], { encoding: "utf8" });
  env.E2E_BEARER_TOKEN = JSON.parse(out).access_token;
}
if (latencyOut) {
  // One run per file (rows are appended per test), and timings measure ONE
  // user — parallel workers would measure contention instead. Override with
  // E2E_WORKERS if you really want that. Truncated only once auth succeeded,
  // so a failed start doesn't wipe a previous report.
  writeFileSync(latencyOut, "");
  env.E2E_LATENCY_OUT = latencyOut;
  if (!(Number(env.E2E_WORKERS) > 0)) env.E2E_WORKERS = "1";
}
const r = spawnSync("npx", ["playwright", "test", ...args], { stdio: "inherit", env });
process.exit(r.status ?? 1);
