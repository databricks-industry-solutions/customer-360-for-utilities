import { defineConfig } from "@playwright/test";

// Smoke flows against a RUNNING app. Run through
// tests/e2e/run.mjs (`npm run test:e2e -- --base-url <app> ...`), which sets:
//   E2E_BASE_URL       app URL (deployed app or http://localhost:8000)
//   E2E_DATASET        which datasets.<name> in tests/fixtures/test_entities.json
//   E2E_BEARER_TOKEN   optional — sent as Authorization, but ONLY to the app's
//                      own origin (tests/e2e/fixtures.ts); never to any other
//                      origin the page might reach
//   E2E_STORAGE_STATE  optional — a saved, logged-in browser state instead

export default defineConfig({
  testDir: "tests/e2e",
  // Above the spec's own waits (60 s title + 60 s header + 90 s settle, plus
  // page load) so their specific messages report first.
  timeout: 240_000,
  // One spec file holds every drawer test; without this they'd all run in one worker.
  fullyParallel: true,
  expect: { timeout: 60_000 },
  workers: Number(process.env.E2E_WORKERS) > 0 ? Number(process.env.E2E_WORKERS) : 4,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    storageState: process.env.E2E_STORAGE_STATE || undefined,
    viewport: { width: 1600, height: 1000 },
    trace: "retain-on-failure",
  },
});
