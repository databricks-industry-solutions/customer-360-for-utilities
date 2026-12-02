// Drawer smoke for every fixture key + search.
// Fixtures: tests/fixtures/test_entities.json, datasets[E2E_DATASET].
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, sseHasError, test } from "./fixtures";

interface Entity {
  id: string;
  category: string;
  premise_number?: string;
  account_number?: string;
  customer_number?: string;
  owner_number?: string;
  customer_name?: string;
}

const dataset = process.env.E2E_DATASET ?? "";
// The fixture file is generated per dataset (scripts/perf/find_fixtures.py) and
// isn't part of a published release — without it there is nothing to smoke.
const FIXTURES = new URL("../fixtures/test_entities.json", import.meta.url);
const fixtures = existsSync(FIXTURES)
  ? (JSON.parse(readFileSync(FIXTURES, "utf8")) as { datasets: Record<string, { entities: Entity[] }> })
  : { datasets: {} };
const entities = fixtures.datasets[dataset]?.entities ?? [];
test.skip(
  entities.length === 0,
  `no fixtures for dataset "${dataset}" — run scripts/perf/find_fixtures.py --dataset ${dataset} ...`,
);

type Kind = "premise" | "customer" | "owner";
const DRAWERS: { kind: Kind; key: keyof Entity; param: string; title: string }[] = [
  { kind: "premise", key: "premise_number", param: "premise", title: "Premise profile" },
  { kind: "customer", key: "account_number", param: "account", title: "Customer profile" },
  { kind: "owner", key: "owner_number", param: "owner", title: "Owner profile" },
];

// One test per distinct (drawer kind, key) — fixtures share keys across
// categories (e.g. a turnover premise can also be the plain residential one).
const cases = DRAWERS.flatMap((d) => {
  const seen = new Set<string>();
  return entities.flatMap((e) => {
    const key = e[d.key];
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ ...d, id: e.id, keyValue: key }];
  });
});

// "Settled" = no .query-pending indicator inside the drawer for STABLE_MS in a row.
// A bare toHaveCount(0) passes instantly if a panel hasn't mounted its
// spinner yet, which would record a too-early time.
const STABLE_MS = 750;
async function waitSettled(page: Page, selector: string, timeoutMs: number): Promise<number> {
  const start = Date.now();
  let quietSince: number | null = null;
  while (Date.now() - start < timeoutMs) {
    const busy = await page.locator(selector).count();
    const now = Date.now();
    if (busy === 0) {
      quietSince ??= now;
      if (now - quietSince >= STABLE_MS) return quietSince;
    } else {
      quietSince = null;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`${selector} still present after ${timeoutMs} ms`);
}

// Header resolved = real content rendered in the drawer body: not the loading
// line, not the "No data" fallback (which can also flash before the query
// starts), not the error. A fixture whose header has no data never gets there
// and times out — a broken key fails, as it should.
async function waitHeader(page: Page) {
  const body = page.locator(".cust-drawer .cust-drawer-body");
  const content = body.locator(":scope > :not(.query-pending):not(.empty-state):not(.error):not(.inline-alert)").first();
  const failed = body.locator(":scope > .error, :scope > .inline-alert");
  await expect(content.or(failed)).toBeVisible({ timeout: 60_000 });
  await expect(failed).toHaveCount(0);
}

// Open every tab in the drawer (tab bodies mount only when selected, so their
// queries never run otherwise) and wait for each to settle.
async function visitTabs(page: Page) {
  const tabs = page.locator('.cust-drawer [role="tab"]');
  const n = await tabs.count();
  for (let i = 0; i < n; i++) {
    const tab = tabs.nth(i);
    if ((await tab.getAttribute("aria-selected")) === "true") continue;
    await tab.click();
    await waitSettled(page, ".cust-drawer .query-pending", 90_000);
    await expect(page.locator(".cust-drawer .error")).toHaveCount(0);
  }
}

function recordLatency(row: Record<string, unknown>) {
  const out = process.env.E2E_LATENCY_OUT;
  if (out) appendFileSync(out, JSON.stringify({ dataset, ...row }) + "\n");
}

// Analytics routes stream SSE: a query failure arrives as a 200 with an error
// event, so watch bodies as well as status codes. Body reads are async, so
// callers must `await errors()` (it drains every pending read) before asserting.
// Only the drawer's own entity queries fail a test (the /api/entity/* and /api/reference routes
// and the load-profile warehouse queries; the search tests add
// /api/search); anything else that errors behind the drawer — map layers,
// search, /api/genie/* — is attached as an annotation instead, since it's
// outside what this smoke covers.
const SEARCH_QUERY = /\/api\/search\?/;
const DRAWER_QUERY = /\/api\/entity\/|\/api\/reference\b|\/api\/analytics\/(?:users\/me\/)?query\/(?:premise|customer)_load_profile\b/;
function annotate(type: string, description: string) {
  // Event handlers can fire after the test body finished (page teardown) —
  // then there's no running test to annotate.
  try {
    test.info().annotations.push({ type, description });
  } catch {
    /* test already finished */
  }
}

function watchApiErrors(page: Page, includeSearch = false): () => Promise<string[]> {
  const errors: string[] = [];
  const pending: Promise<void>[] = [];
  page.on("response", (r) => {
    const url = r.url();
    if (!url.includes("/api/")) return;
    const counts = DRAWER_QUERY.test(url) || (includeSearch && SEARCH_QUERY.test(url));
    if (!counts) {
      if (r.status() >= 400) annotate("non-drawer api error", `${r.status()} ${url}`);
      return;
    }
    if (r.status() >= 400) {
      errors.push(`${r.status()} ${url}`);
      return;
    }
    pending.push(r.text().then(
      (text) => {
        if (sseHasError(text)) errors.push(`SSE error ${url}: ${text.slice(0, 200)}`);
      },
      // Chrome discards the body of a response the app superseded (e.g. the
      // load-profile panel re-querying once it picks a month), so an unreadable
      // body can't be told apart from a normal cancel: note it, don't fail.
      () => annotate("unreadable drawer response", url),
    ));
  });
  return async () => {
    // Responses can keep arriving while earlier bodies are read; drain until
    // no new reads were queued during the wait.
    let seen = -1;
    while (seen !== pending.length) {
      seen = pending.length;
      await Promise.all(pending);
    }
    return errors;
  };
}

for (const c of cases) {
  test(`${c.kind} drawer: ${c.id}`, async ({ page }) => {
    const apiErrors = watchApiErrors(page);
    const t0 = Date.now();
    await page.goto(`/?${c.param}=${encodeURIComponent(c.keyValue)}`);

    const drawer = page.locator(".cust-drawer");
    await expect(drawer.locator(".cust-drawer-title")).toHaveText(c.title);
    // App booted and the drawer shell is up — everything after this is the
    // drawer's own data loading (header_ms / settled_ms also include boot).
    const shellMs = Date.now() - t0;
    // Header resolved = real content rendered in the drawer body: not the
    // loading line, not the "No data" fallback (which can also flash before
    // the query starts), not the error. A fixture whose header has no data
    // never gets there and times out — a broken key fails, as it should.
    await waitHeader(page);
    const headerMs = Date.now() - t0;
    // Every visible panel settled (and stayed settled).
    const settledMs = (await waitSettled(page, ".cust-drawer .query-pending", 90_000)) - t0;
    await expect(drawer.locator(".error")).toHaveCount(0);
    // Timings above are the default tab; now exercise the rest.
    await visitTabs(page);
    expect(await apiErrors()).toEqual([]);

    recordLatency({
      drawer: c.kind, fixture: c.id, shell_ms: shellMs, header_ms: headerMs, settled_ms: settledMs,
      header_after_shell_ms: headerMs - shellMs, settled_after_shell_ms: settledMs - shellMs,
    });
  });
}

test("search: exact account number opens the customer", async ({ page }) => {
  const e = entities.find((x) => x.category === "plain_residential" && x.account_number);
  test.skip(!e, "no plain_residential fixture");
  const apiErrors = watchApiErrors(page, true);
  await page.goto("/");
  const box = page.getByPlaceholder("Search address, city, or account…");
  await box.fill(e!.account_number!);
  const first = page.locator(".topbar-search-results .search-result-row").first();
  await expect(first).toBeVisible();
  await first.dispatchEvent("mousedown");
  await page.getByText("Expand full profile →").first().click();
  const drawer = page.locator(".cust-drawer");
  await expect(drawer.locator(".cust-drawer-title")).toHaveText("Customer profile");
  await waitHeader(page);
  await waitSettled(page, ".cust-drawer .query-pending", 90_000);
  expect(await apiErrors()).toEqual([]);
});

// A commercial_parent has no premise or account, so it has no drawer; the
// top-bar search is how it's reached. It must come back as an org result.
test("search: a commercial_parent org is found by name", async ({ page }) => {
  const e = entities.find((x) => x.category === "commercial_parent" && x.customer_name);
  test.skip(!e, "no commercial_parent fixture with a name");
  const apiErrors = watchApiErrors(page, true);
  await page.goto("/");
  await page.getByPlaceholder("Search address, city, or account…").fill(e!.customer_name!);
  const row = page.locator(".topbar-search-results .search-result-row", { hasText: e!.customer_name! }).first();
  await expect(row).toBeVisible();
  await expect(row.locator(".meta")).toContainText("sites");
  expect(await apiErrors()).toEqual([]);
});

// The Explorer loads the reference data (demo config + active programs) from
// Lakebase on boot; the program-layer picker and CsatView's periods read it.
test("reference: the Explorer gets the demo config and the active programs", async ({ page }) => {
  const reply = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/reference");
  await page.goto("/");
  const r = await reply;
  expect(r.status()).toBe(200);
  const body = await r.json();
  expect(body.header.as_of_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(body.programs.length).toBeGreaterThan(0);
});

// Box-select drives a real mouse drag on the deck.gl canvas; synthetic drags
// have not been reliable on this map; needs a real-mouse approach.
test.fixme("box-select a region focuses the cohort", async () => {});
// Submit Feedback has its own spec: tests/e2e/feedback.spec.ts.
