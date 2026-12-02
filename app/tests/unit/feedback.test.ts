// Submit Feedback: annotation burn-in, the wire
// envelope, and the route's validation / idempotency / failure handling with
// the two durable writes faked.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { deflateSync } from "node:zlib";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { burnAnnotations, HIGHLIGHT_RGB, isBlank, normalise } from "../../client/src/feedback/annotate";
import { encodeEnvelope, FEEDBACK_CONTENT_TYPE, MAX_PNG_BYTES, parseEnvelope, pngDimensions } from "../../client/src/feedback/envelope";
import { feedbackRouter, isSetupError, rateLimiter, volumePathFor, type FeedbackRow, type FeedbackStore } from "../../server/feedback";

function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array()),
  ]);
}

// A W x H image filled with one mid-grey colour.
function grey(w: number, h: number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i += 4) { px[i] = 120; px[i + 1] = 130; px[i + 2] = 140; px[i + 3] = 255; }
  return px;
}
const at = (px: Uint8ClampedArray, w: number, x: number, y: number) => Array.from(px.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));

describe("burnAnnotations", () => {
  it("redact burns solid black pixels over the whole box and nothing outside it", () => {
    const w = 40, h = 30, px = grey(w, h);
    burnAnnotations(px, w, h, [{ kind: "redact", x: 10, y: 5, w: 12, h: 8 }]);
    for (let y = 5; y < 13; y++) for (let x = 10; x < 22; x++) expect(at(px, w, x, y)).toEqual([0, 0, 0, 255]);
    expect(at(px, w, 9, 5)).toEqual([120, 130, 140, 255]);
    expect(at(px, w, 22, 12)).toEqual([120, 130, 140, 255]);
    expect(at(px, w, 10, 13)).toEqual([120, 130, 140, 255]);
  });

  it("highlight draws an outline and leaves the inside visible", () => {
    const w = 40, h = 30, px = grey(w, h);
    burnAnnotations(px, w, h, [{ kind: "highlight", x: 5, y: 5, w: 20, h: 15 }]);
    expect(at(px, w, 5, 5)).toEqual([...HIGHLIGHT_RGB, 255]);
    expect(at(px, w, 24, 19)).toEqual([...HIGHLIGHT_RGB, 255]);
    // Interior untouched.
    for (let y = 9; y < 16; y++) for (let x = 9; x < 21; x++) expect(at(px, w, x, y)).toEqual([120, 130, 140, 255]);
  });

  it("a redaction wins where it overlaps a highlight, whatever the order drawn", () => {
    const w = 30, h = 30, px = grey(w, h);
    burnAnnotations(px, w, h, [
      { kind: "redact", x: 0, y: 0, w: 10, h: 10 },
      { kind: "highlight", x: 0, y: 0, w: 20, h: 20 },
    ]);
    expect(at(px, w, 0, 0)).toEqual([0, 0, 0, 255]);
    expect(at(px, w, 19, 19)).toEqual([...HIGHLIGHT_RGB, 255]);
  });

  it("normalises boxes dragged up-left and clamps them to the image", () => {
    expect(normalise({ kind: "redact", x: 30, y: 20, w: -40, h: -10 }, 25, 25)).toEqual({ kind: "redact", x: 0, y: 10, w: 25, h: 10 });
    expect(normalise({ kind: "redact", x: 5, y: 5, w: 0, h: 9 }, 25, 25)).toBeNull();
  });

  it("rejects a buffer that doesn't match the dimensions", () => {
    expect(() => burnAnnotations(new Uint8ClampedArray(8), 3, 3, [])).toThrow();
  });
});

describe("isBlank", () => {
  it("is true for one flat colour and false once any pixel differs", () => {
    const px = grey(8, 8);
    expect(isBlank(px)).toBe(true);
    expect(isBlank(new Uint8ClampedArray(8 * 8 * 4))).toBe(true);
    px[100] = 0;
    expect(isBlank(px)).toBe(false);
  });
});

describe("envelope", () => {
  it("round-trips metadata and PNG bytes", () => {
    const p = png(3, 2);
    const e = parseEnvelope(encodeEnvelope({ a: "é", b: [1] }, p));
    expect(e.ok).toBe(true);
    if (!e.ok) return;
    expect(e.meta).toEqual({ a: "é", b: [1] });
    expect(Buffer.from(e.png).equals(Buffer.from(p))).toBe(true);
  });

  it("rejects truncated, oversized and malformed bodies", () => {
    expect(parseEnvelope(new Uint8Array([0, 0])).ok).toBe(false);
    const bad = encodeEnvelope({ x: 1 }, png(1, 1));
    expect(parseEnvelope(bad.subarray(0, 8)).ok).toBe(false);
    const notJson = new Uint8Array([0, 0, 0, 2, 0x7b, 0x7b, 1]);
    expect(parseEnvelope(notJson).ok).toBe(false);
    expect(parseEnvelope(encodeEnvelope({}, new Uint8Array())).ok).toBe(false);
    expect(parseEnvelope(encodeEnvelope({}, new Uint8Array(MAX_PNG_BYTES + 1))).ok).toBe(false);
  });

  it("reads PNG dimensions and rejects non-PNGs", () => {
    expect(pngDimensions(png(640, 480))).toEqual({ width: 640, height: 480 });
    const jpeg = new Uint8Array(64); jpeg[0] = 0xff; jpeg[1] = 0xd8;
    expect(pngDimensions(jpeg)).toBeNull();
    const zero = png(1, 1); zero.set([0, 0, 0, 0], 16);
    expect(pngDimensions(zero)).toBeNull();
  });
});

describe("rateLimiter", () => {
  it("allows 5 per minute per actor", () => {
    let t = 0;
    const allow = rateLimiter(5, 60_000, () => t);
    for (let i = 0; i < 5; i++) expect(allow("a")).toBe(true);
    expect(allow("a")).toBe(false);
    expect(allow("b")).toBe(true);
    t = 60_001;
    expect(allow("a")).toBe(true);
  });
});

describe("volumePathFor", () => {
  it("files by UTC year and month", () => {
    expect(volumePathFor("c", "s_feedback", "id", new Date("2026-01-31T23:30:00Z")))
      .toBe("/Volumes/c/s_feedback/app_feedback/2026/01/id.png");
  });
});

// ---------------------------------------------------------------- the route

class FakeStore implements FeedbackStore {
  files = new Map<string, Uint8Array>();
  rows = new Map<string, FeedbackRow>();
  uploads = 0;
  failInsert = 0;
  failUpload = 0;
  insertError = "insert boom";
  async find(id: string) { return this.rows.get(id) ?? null; }
  async upload(path: string, p: Uint8Array) {
    if (this.failUpload > 0) { this.failUpload--; throw new Error("upload boom"); }
    this.uploads++;
    this.files.set(path, p);
  }
  async insert(row: FeedbackRow) {
    if (this.failInsert > 0) { this.failInsert--; throw new Error(this.insertError); }
    // Like the MERGE: insert, or replace the same actor's row.
    const cur = this.rows.get(row.feedback_id);
    if (!cur || cur.actor_id === row.actor_id) this.rows.set(row.feedback_id, row);
  }
}

describe("POST /api/feedback", () => {
  let server: Server;
  let base = "";
  let store: FakeStore;
  let allowAll = true;
  const ID = "5f0c1f6e-6a7b-4c2d-9e8f-0a1b2c3d4e5f";

  beforeAll(async () => {
    const app = express();
    app.use("/api/feedback", feedbackRouter({
      store: () => store,
      catalog: () => "cat",
      schema: () => "s_feedback",
      appVersion: "abc123",
      allow: () => allowAll,
      now: () => new Date("2026-11-06T12:00:00Z"),
    }));
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => { store = new FakeStore(); allowAll = true; });

  const meta = (over: Record<string, unknown> = {}) => ({
    feedback_id: ID, message: "The legend overlaps the chart", route: "/?premise=1",
    app_context: { map: { grain: "premise" } }, ...over,
  });
  const post = (body: Uint8Array, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/feedback`, {
      method: "POST",
      headers: { "Content-Type": FEEDBACK_CONTENT_TYPE, "x-forwarded-user": "u1", "x-forwarded-email": "u1@example.com", ...headers },
      body: new Blob([body as BlobPart]),
    });

  it("stores the PNG then the row, with the server's path, hash and identity", async () => {
    const p = png(20, 10);
    const r = await post(encodeEnvelope(meta(), p));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ feedback_id: ID });
    const path = `/Volumes/cat/s_feedback/app_feedback/2026/11/${ID}.png`;
    expect(store.files.has(path)).toBe(true);
    const row = store.rows.get(ID)!;
    expect(row).toMatchObject({
      actor_id: "u1", user_email: "u1@example.com", message: "The legend overlaps the chart",
      route: "/?premise=1", app_version: "abc123", screenshot_path: path,
    });
    expect(JSON.parse(row.app_context)).toEqual({ map: { grain: "premise" } });
    expect(row.content_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a repeated submit with the same feedback_id keeps one record and one file", async () => {
    const body = encodeEnvelope(meta(), png(4, 4));
    expect((await post(body)).status).toBe(200);
    const again = await post(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ feedback_id: ID, duplicate: true });
    expect(store.rows.size).toBe(1);
    expect(store.uploads).toBe(1);
  });

  it("a retry with a changed image or message replaces the stored file and row", async () => {
    const first = png(4, 4);
    expect((await post(encodeEnvelope(meta(), first))).status).toBe(200);
    const path = store.rows.get(ID)!.screenshot_path;
    const redacted = png(4, 5);
    const r = await post(encodeEnvelope(meta({ message: "now redacted" }), redacted));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ feedback_id: ID, replaced: true });
    expect(store.rows.size).toBe(1);
    expect(store.files.size).toBe(1);
    expect(Buffer.from(store.files.get(path)!).equals(Buffer.from(redacted))).toBe(true);
    expect(store.rows.get(ID)!.message).toBe("now redacted");
    expect(store.rows.get(ID)!.screenshot_path).toBe(path);
  });

  it("a missing table or grant is a non-retryable 503", async () => {
    store.failInsert = 1;
    store.insertError = "statement FAILED: [TABLE_OR_VIEW_NOT_FOUND] The table or view `c`.`s`.`app_feedback` cannot be found.";
    const r = await post(encodeEnvelope(meta(), png(4, 4)));
    expect(r.status).toBe(503);
    expect((await r.json()).retryable).toBe(false);
    expect(isSetupError("volume upload 403: denied")).toBe(true);
    expect(isSetupError("volume upload 500: oops")).toBe(false);
    expect(isSetupError("statement timeout: warehouse did not respond")).toBe(false);
  });

  it("another user can't reuse (or overwrite) an existing feedback_id", async () => {
    await post(encodeEnvelope(meta(), png(4, 4)));
    const r = await post(encodeEnvelope(meta(), png(4, 4)), { "x-forwarded-user": "intruder" });
    expect(r.status).toBe(409);
    expect(store.uploads).toBe(1);
  });

  it("upload ok + insert failed is a retryable 503; the retry completes it", async () => {
    store.failInsert = 1;
    const body = encodeEnvelope(meta(), png(4, 4));
    const r = await post(body);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ retryable: true, feedback_id: ID });
    expect(store.rows.size).toBe(0);
    expect(store.files.size).toBe(1); // the orphan the daily sweep would remove
    const retry = await post(body);
    expect(retry.status).toBe(200);
    expect(store.rows.size).toBe(1);
    expect(store.files.size).toBe(1); // same path, overwritten
  });

  it("an upload failure stores nothing", async () => {
    store.failUpload = 1;
    expect((await post(encodeEnvelope(meta(), png(4, 4)))).status).toBe(503);
    expect(store.rows.size + store.files.size).toBe(0);
  });

  it("rejects non-PNG, oversize dimensions, bad metadata and the wrong content type", async () => {
    const jpeg = new Uint8Array(100); jpeg[0] = 0xff;
    expect((await post(encodeEnvelope(meta(), jpeg))).status).toBe(400);
    expect((await post(encodeEnvelope(meta(), png(9000, 2)))).status).toBe(400);
    expect((await post(encodeEnvelope(meta({ feedback_id: "not-a-uuid" }), png(2, 2)))).status).toBe(400);
    expect((await post(encodeEnvelope(meta({ message: "   " }), png(2, 2)))).status).toBe(400);
    expect((await post(encodeEnvelope(meta({ actor_id: "someone-else" }), png(2, 2)))).status).toBe(400);
    expect((await post(encodeEnvelope(meta({ app_context: { x: "y".repeat(17_000) } }), png(2, 2)))).status).toBe(400);
    expect((await post(encodeEnvelope(meta(), png(2, 2)), { "Content-Type": "image/png" })).status).toBe(415);
    expect(store.uploads).toBe(0);
  });

  it("rejects a body over the size limit", async () => {
    const r = await post(encodeEnvelope(meta(), new Uint8Array(MAX_PNG_BYTES + 200_000)));
    expect(r.status).toBe(413);
  });

  it("requires an identity and honours the rate limit", async () => {
    expect((await post(encodeEnvelope(meta(), png(2, 2)), { "x-forwarded-user": "" })).status).toBe(401);
    allowAll = false;
    expect((await post(encodeEnvelope(meta(), png(2, 2)))).status).toBe(429);
  });

  it("stores SQL-looking text as plain data", async () => {
    const msg = "'); DROP TABLE app_feedback; --";
    await post(encodeEnvelope(meta({ message: msg }), png(2, 2)));
    expect(store.rows.get(ID)!.message).toBe(msg);
  });
});
