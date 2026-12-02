// Cold-warehouse status: with the app's SQL warehouse STOPPED, opening the app
// must surface "warming up" from both read paths —
//   - analytics (AppKit SSE): `warehouse_status` events with a non-RUNNING state;
//   - warehouse-direct map routes (dbx.ts): GET /api/config/warehouse polled by
//     useWarehouseStatusWhile reports a non-RUNNING state;
// and the ResourceStatusIndicator toast shows, then clears once data loads.
//
// Opt-in, because it needs a stopped warehouse (and starts it):
//   E2E_COLD_WAREHOUSE=1 npm run test:e2e -- --base-url <url> --dataset <d> \
//     --profile <p> tests/e2e/cold-warehouse.spec.ts
import { expect, test } from "./fixtures";

test.skip(process.env.E2E_COLD_WAREHOUSE !== "1", "set E2E_COLD_WAREHOUSE=1 with the app's warehouse stopped");

const TOAST = "SQL warehouse warming up";

test("a stopped warehouse shows warming-up status on both read paths", async ({ page }) => {
  test.setTimeout(300_000);
  // Straight to the app origin (page.request would skip the fixture's
  // origin-scoped bearer route); the token goes nowhere else.
  const bearer = process.env.E2E_BEARER_TOKEN;
  const pre = await fetch(`${process.env.E2E_BASE_URL}/api/config/warehouse`, {
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
  expect(pre.ok).toBe(true);
  const preState = ((await pre.json()) as { state: string }).state;
  expect(preState, "this test needs the app's SQL warehouse stopped").not.toBe("RUNNING");

  const analyticsStates: string[] = [];
  const dbxStates: string[] = [];
  const pending: Promise<void>[] = [];
  page.on("response", (res) => {
    const path = new URL(res.url()).pathname;
    if (path.startsWith("/api/analytics/query/")) {
      pending.push(res.text().then((body) => {
        for (const line of body.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const d = JSON.parse(line.slice(5).trim()) as { type?: string; status?: { state?: string } };
            if (d.type === "warehouse_status" && d.status?.state) analyticsStates.push(d.status.state);
          } catch { /* not JSON */ }
        }
      }, () => {}));
    } else if (path === "/api/config/warehouse") {
      pending.push(res.json().then((j: { state?: string }) => { if (j.state) dbxStates.push(j.state); }, () => {}));
    }
  });

  await page.goto("/");
  await expect(page.getByText(TOAST)).toBeVisible({ timeout: 60_000 });
  // The toast clears once nothing is waiting on the warehouse any more.
  await expect(page.getByText(TOAST)).toHaveCount(0, { timeout: 240_000 });
  await Promise.all(pending);

  test.info().annotations.push(
    { type: "warehouse before", description: preState },
    { type: "analytics warehouse_status", description: [...new Set(analyticsStates)].join(",") },
    { type: "/api/config/warehouse", description: [...new Set(dbxStates)].join(",") },
  );
  expect(analyticsStates.some((s) => s !== "RUNNING"), "analytics streamed a non-RUNNING warehouse_status").toBe(true);
  expect(dbxStates.some((s) => s !== "RUNNING"), "the map's warehouse-direct path reported a non-RUNNING state").toBe(true);
  expect(analyticsStates, "analytics saw the warehouse reach RUNNING").toContain("RUNNING");
});
