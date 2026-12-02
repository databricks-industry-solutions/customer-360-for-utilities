import { defineConfig } from "vitest/config";

// Two projects:
//   unit        — pure server logic and the query-file contract; no network.
//   integration — routes booted in a real AppKit app (createTestApp) with the
//                 workspace edge faked; later also the dev Lakebase project
//                 (those tests skip themselves when its env is absent).
// Both run in `npm test` and therefore in `npm run build`.
// Playwright (tests/e2e) has its own runner and config.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node",
          // server/*.ts resolve the schema at import time.
          env: { DATABRICKS_CATALOG: "test_catalog", DATABRICKS_SCHEMA: "test_schema" },
        },
      },
      {
        test: {
          name: "integration", include: ["tests/integration/**/*.test.ts"], environment: "node",
          testTimeout: 60_000,
          env: { DATABRICKS_CATALOG: "test_catalog", DATABRICKS_SCHEMA: "test_schema" },
        },
      },
    ],
  },
});
