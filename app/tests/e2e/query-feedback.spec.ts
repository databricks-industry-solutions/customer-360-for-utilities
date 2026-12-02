// What a panel shows while it waits, and how a drawer handles a Lakebase read that
// can't answer. Responses are stubbed or delayed in the browser, so these run
// against any deployed app with a warm warehouse. The premise drawer reads
// Lakebase (/api/entity/premise); its smart-meter chart stays on the warehouse.
//
//   npm run test:e2e -- --base-url <url> --dataset <dataset> --profile <p> \
//     tests/e2e/query-feedback.spec.ts
//
// The real stopped-warehouse check is cold-warehouse.spec.ts (opt-in).
import { existsSync, readFileSync } from "node:fs";
import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";

const dataset = process.env.E2E_DATASET ?? "";
const FIXTURES = new URL("../fixtures/test_entities.json", import.meta.url);
const entities: { premise_number?: string }[] = existsSync(FIXTURES)
  ? (JSON.parse(readFileSync(FIXTURES, "utf8")).datasets?.[dataset]?.entities ?? [])
  : [];
const PREMISE = entities.find((e) => e.premise_number)?.premise_number;
test.skip(!PREMISE, `no premise fixture for dataset "${dataset}"`);

const SLOW_MS = 6_000;
const delayed = (ms: number) => async (route: Route) => {
  await new Promise((r) => setTimeout(r, ms));
  // fallback(), not continue(): continue() would skip the fixture's
  // context-level route that adds the bearer token.
  await route.fallback().catch(() => {});
};
const json = (status: number, body: unknown) => (route: Route) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const drawer = (page: Page) => page.locator(".cust-drawer");
const loadProfileCard = (page: Page) =>
  drawer(page).locator(".card", { has: page.getByRole("heading", { name: "Hourly Load Profile" }) });

test("a slow warehouse panel says so with elapsed time while the rest of the drawer renders", async ({ page }) => {
  await page.route("**/api/analytics/query/premise_load_profile*", delayed(SLOW_MS));
  await page.goto(`/?premise=${PREMISE}`);
  const msg = loadProfileCard(page).locator(".query-pending-msg");
  await expect(msg).toHaveText(/^Running on SQL warehouse… \d+ s$/, { timeout: 60_000 });
  // The timer ticks.
  const first = await msg.textContent();
  await expect(msg).not.toHaveText(first ?? "", { timeout: 5_000 });
  // Partial render: the header and other panels are already up
  // while the smart-meter chart is still pending — no whole-drawer spinner.
  await expect(drawer(page).locator(".header-strip h1")).toBeVisible();
  await expect(loadProfileCard(page).locator(".query-pending")).toBeVisible();
  // And it fills in under its own indicator, with data rather than an error.
  await expect(loadProfileCard(page).locator(".query-pending")).toHaveCount(0, { timeout: 60_000 });
  await expect(loadProfileCard(page).locator(".error")).toHaveCount(0);
});

test("a starting warehouse reads 'SQL warehouse starting…'", async ({ page }) => {
  // The map's warehouse-direct routes poll /api/config/warehouse while slow
  // and publish its state app-wide; pending panels read that aggregate.
  await page.route("**/api/config/warehouse", json(200, { state: "STARTING" }));
  await page.route("**/api/genie/**", delayed(20_000));
  await page.route("**/api/analytics/query/premise_load_profile*", delayed(20_000));
  // The stubbed state reaches the panel through the map's warehouse poll,
  // which runs while the map waits on the warehouse routes; the browser
  // territory takes the map off them, so keep this page on the routes.
  await page.goto(`/?premise=${PREMISE}&map_territory=off`);
  await expect(loadProfileCard(page).locator(".query-pending-msg"))
    .toHaveText(/^SQL warehouse starting… \d+ s$/, { timeout: 60_000 });
});

test.describe("Lakebase drawer states", () => {
  test("retry after a 503 recovers the drawer", async ({ page }) => {
    let stub = true;
    await page.route("**/api/entity/premise/**", (route) =>
      stub ? json(503, { error: "Lakebase unavailable." })(route) : route.fallback());
    await page.goto(`/?premise=${PREMISE}`);
    const alert = drawer(page).locator('.inline-alert[data-failure="unavailable"]');
    await expect(alert).toContainText("Couldn't load this record", { timeout: 60_000 });
    stub = false;
    await alert.getByRole("button", { name: "Retry" }).click();
    await expect(drawer(page).locator(".header-strip h1")).toBeVisible({ timeout: 30_000 });
    await expect(alert).toHaveCount(0);
  });

  for (const [name, handler] of [
    ["503", json(503, { error: "Lakebase unavailable." })],
    ["network failure", (route: Route) => route.abort("connectionrefused")],
  ] as const) {
    test(`Lakebase down (${name}) → inline error with retry, never a blank drawer`, async ({ page }) => {
      await page.route("**/api/entity/premise/**", handler);
      await page.goto(`/?premise=${PREMISE}`);
      const alert = drawer(page).locator('.inline-alert[data-failure="unavailable"]');
      await expect(alert).toContainText("Couldn't load this record", { timeout: 60_000 });
      await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
      // The shell stays usable.
      await expect(page.locator(".topbar")).toBeVisible();
    });
  }

  test("a 4xx is the server's error, not a retryable outage", async ({ page }) => {
    await page.route("**/api/entity/premise/**", json(400, { error: "Invalid premise_number." }));
    await page.goto(`/?premise=${PREMISE}`);
    await expect(drawer(page).locator(".error")).toHaveText("Invalid premise_number.", { timeout: 60_000 });
    await expect(drawer(page).locator(".inline-alert")).toHaveCount(0);
  });
});
