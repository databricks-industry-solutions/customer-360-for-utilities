// Submit Feedback, against a
// deployed app:
//   - submit with one highlight + one redact → one app_feedback row with the
//     message, actor, route and app_context; screenshot_path and the FILE
//     column resolve to the PNG; the stored PNG has a non-blank map region and
//     a solid black redaction;
//   - the same request again → still one row and one file;
//   - a 503 then Retry in the dialog → sent (stubbed);
//   - non-PNG, bad dimensions, oversize and rate-limit excess are rejected.
//
// Reading the row back needs the workspace too (the runner's --profile token
// is the developer's own, which can read the table):
//   E2E_WORKSPACE_HOST, E2E_WAREHOUSE_ID, E2E_FEEDBACK_TABLE (catalog.schema.app_feedback)
import { test, expect } from "./fixtures";
import { deflateSync } from "node:zlib";
import { encodeEnvelope, FEEDBACK_CONTENT_TYPE } from "../../client/src/feedback/envelope";

const BASE = process.env.E2E_BASE_URL ?? "";
const BEARER = process.env.E2E_BEARER_TOKEN;
const HOST = process.env.E2E_WORKSPACE_HOST?.replace(/\/+$/, "");
const WAREHOUSE = process.env.E2E_WAREHOUSE_ID;
const TABLE = process.env.E2E_FEEDBACK_TABLE;
const canVerify = Boolean(BEARER && HOST && WAREHOUSE && TABLE && /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.app_feedback$/.test(TABLE ?? ""));

test.describe.configure({ mode: "serial" });

async function sql(statement: string, params: Record<string, string>): Promise<unknown[][]> {
  const r = await fetch(`${HOST}/api/2.0/sql/statements`, {
    method: "POST",
    headers: { Authorization: `Bearer ${BEARER}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      warehouse_id: WAREHOUSE, statement, wait_timeout: "50s",
      parameters: Object.entries(params).map(([name, value]) => ({ name, value })),
    }),
  });
  const j = await r.json();
  if (j.status?.state !== "SUCCEEDED") throw new Error(`sql ${j.status?.state}: ${JSON.stringify(j.status?.error)}`);
  return j.result?.data_array ?? [];
}

async function postRaw(body: Uint8Array, contentType = FEEDBACK_CONTENT_TYPE) {
  return fetch(`${BASE}/api/feedback`, {
    method: "POST",
    headers: { "Content-Type": contentType, ...(BEARER ? { Authorization: `Bearer ${BEARER}` } : {}) },
    body: new Blob([body as BlobPart]),
  });
}

// Open the app on the map and wait for it to draw data: the warehouse routes,
// or the browser territory (after which the map makes no warehouse calls).
async function openMap(page: import("@playwright/test").Page) {
  const data = page.waitForResponse((r) => /\/api\/(genie\/(cells|points)|map\/territory)/.test(r.url()) && r.ok(), { timeout: 90_000 });
  await page.goto("/");
  await page.locator(".maplibregl-canvas").first().waitFor({ state: "visible", timeout: 60_000 });
  await data;
  await page.waitForTimeout(3000);
}

// Drag between two points given as fractions of the element's box.
async function drag(page: import("@playwright/test").Page, sel: string, from: [number, number], to: [number, number]) {
  const box = (await page.locator(sel).boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * ((from[0] + to[0]) / 2), box.y + box.height * ((from[1] + to[1]) / 2), { steps: 4 });
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 4 });
  await page.mouse.up();
}

let sentBody: Uint8Array | null = null;
let sentId = "";

test("submit with a highlight and a redaction stores one row and the burned PNG", async ({ page }) => {
  test.setTimeout(240_000);
  await openMap(page);
  const mapBox = (await page.locator(".maplibregl-canvas").first().boundingBox())!;
  const viewport = page.viewportSize()!;

  await page.getByRole("button", { name: /Feedback/ }).click();
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  await expect(dialog).toBeVisible({ timeout: 30_000 });

  // Redact the top-left of the screenshot, highlight an area in the middle.
  await dialog.getByRole("button", { name: "Redact" }).click();
  await drag(page, ".feedback-canvas", [0.02, 0.02], [0.22, 0.18]);
  await dialog.getByRole("button", { name: "Highlight" }).click();
  await drag(page, ".feedback-canvas", [0.55, 0.5], [0.75, 0.7]);
  await expect(dialog.locator(".feedback-box")).toHaveCount(2);

  const tag = `e2e-feedback-${Date.now()}`;
  await dialog.locator("#feedback-message").fill(`Playwright check ${tag}`);
  const req = page.waitForRequest((r) => r.url().endsWith("/api/feedback") && r.method() === "POST");
  await dialog.getByRole("button", { name: "Send" }).click();
  sentBody = new Uint8Array((await req).postDataBuffer()!);
  await expect(dialog.getByText("Thanks — sent.")).toBeVisible({ timeout: 120_000 });

  test.skip(!canVerify, "set E2E_WORKSPACE_HOST / E2E_WAREHOUSE_ID / E2E_FEEDBACK_TABLE to verify the stored row");
  const rows = await sql(
    `SELECT feedback_id, actor_id, route, app_context:map.grain::string, app_context:app.view::string,
            screenshot_path, screenshot.uri, screenshot.size, content_sha256, app_version
     FROM ${TABLE} WHERE message = :m`,
    { m: `Playwright check ${tag}` },
  );
  expect(rows).toHaveLength(1);
  const [id, actor, route, grain, view, path, uri, size, sha, version] = rows[0] as string[];
  sentId = id;
  expect(actor).toBeTruthy();
  expect(route).toBe("/");
  expect(grain).toBeTruthy();
  expect(view).toBeTruthy();
  expect(path).toMatch(new RegExp(`^/Volumes/.+/app_feedback/\\d{4}/\\d{2}/${id}\\.png$`));
  expect(uri).toBe(`dbfs:${path}`);
  expect(Number(size)).toBeGreaterThan(10_000);
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  expect(version).not.toBe("unknown");

  // The stored file: decode it in the page and check pixels.
  const file = await fetch(`${HOST}/api/2.0/fs/files${encodeURI(path)}`, { headers: { Authorization: `Bearer ${BEARER}` } });
  expect(file.ok).toBe(true);
  const b64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  const check = await page.evaluate(async ({ b64, mapBox, viewport }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const sx = img.width / viewport.width, sy = img.height / viewport.height;
    // Inside the redaction (with a margin): every pixel black.
    const rx0 = Math.ceil(img.width * 0.04), ry0 = Math.ceil(img.height * 0.04);
    const red = ctx.getImageData(rx0, ry0, Math.floor(img.width * 0.16), Math.floor(img.height * 0.12)).data;
    let nonBlack = 0;
    for (let i = 0; i < red.length; i += 4) if (red[i] || red[i + 1] || red[i + 2] || red[i + 3] !== 255) nonBlack++;
    // The map region (bottom-right quarter of the map, away from both boxes):
    // a real map has many colours.
    const mx = Math.floor((mapBox.x + mapBox.width * 0.78) * sx), my = Math.floor((mapBox.y + mapBox.height * 0.75) * sy);
    const md = ctx.getImageData(mx, my, Math.floor(mapBox.width * 0.2 * sx), Math.floor(mapBox.height * 0.2 * sy)).data;
    const colours = new Set<number>();
    for (let i = 0; i < md.length; i += 16) colours.add((md[i] << 16) | (md[i + 1] << 8) | md[i + 2]);
    return { w: img.width, h: img.height, nonBlack, mapColours: colours.size };
  }, { b64, mapBox, viewport });
  expect(check.w).toBe(viewport.width);
  expect(check.nonBlack).toBe(0);
  expect(check.mapColours).toBeGreaterThan(20);
});

test("the same submission again keeps one record and one file", async () => {
  test.skip(!sentBody || !canVerify, "needs the first test's request and the workspace env");
  const r = await postRaw(sentBody!);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ feedback_id: sentId, duplicate: true });
  const rows = await sql(`SELECT count(*) FROM ${TABLE} WHERE feedback_id = :id`, { id: sentId });
  expect(Number(rows[0][0])).toBe(1);
});

test("a failed save shows Retry, and the retry sends it", async ({ page }) => {
  test.setTimeout(180_000);
  await openMap(page);
  let calls = 0;
  const ids: string[] = [];
  await page.route("**/api/feedback", async (route) => {
    calls++;
    const body = route.request().postDataBuffer()!;
    const len = body.readUInt32BE(0);
    ids.push(JSON.parse(body.subarray(4, 4 + len).toString("utf8")).feedback_id);
    if (calls === 1) {
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Feedback couldn't be saved. Please try again.", retryable: true }) });
    } else {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ feedback_id: ids[0] }) });
    }
  });
  await page.getByRole("button", { name: /Feedback/ }).click();
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  await dialog.locator("#feedback-message").fill("retry check");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toContainText("couldn't be saved");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(dialog.getByText("Thanks — sent.")).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});

function tinyPng(width: number, height: number): Uint8Array {
  const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0); out.write(type, 4, "ascii"); data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(4))), chunk("IEND", Buffer.alloc(0))]);
}

test("bad uploads and rate-limit excess are rejected", async () => {
  test.skip(!BEARER, "needs --profile (direct requests to the app)");
  const meta = (id: string) => ({ feedback_id: id, message: "security check", route: "/", app_context: {} });
  const uuid = () => crypto.randomUUID();
  expect((await postRaw(encodeEnvelope(meta(uuid()), new Uint8Array(200).fill(0xff)))).status).toBe(400);
  expect((await postRaw(encodeEnvelope(meta(uuid()), tinyPng(9000, 10)))).status).toBe(400);
  expect((await postRaw(encodeEnvelope(meta(uuid()), tinyPng(2, 2)), "image/png")).status).toBe(415);
  const big = await postRaw(encodeEnvelope(meta(uuid()), new Uint8Array(11 * 1024 * 1024)));
  expect(big.status).toBe(413);
  expect((await postRaw(encodeEnvelope({ ...meta(uuid()), actor_id: "someone-else" }, tinyPng(2, 2)))).status).toBe(400);
  // Rate limit: 5 accepted-for-processing per minute per user. The first test
  // used one; these use the rest (each stores a tiny row), then one more is 429.
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) statuses.push((await postRaw(encodeEnvelope(meta(uuid()), tinyPng(2, 2)))).status);
  expect(statuses).toContain(429);
  expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(4);
});
