// Gzipped JSON for the map routes: negotiation and the size threshold.
import { gunzipSync } from "node:zlib";
import type { Response } from "express";
import { describe, expect, it } from "vitest";
import { acceptsGzip, MIN_GZIP_BYTES, sendJson } from "../../server/compressJson";

function fakeRes() {
  const headers: Record<string, string> = {};
  let body: Buffer | undefined;
  const res = {
    setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
    end: (b: Buffer) => { body = b; },
  } as unknown as Response;
  return { res, headers, body: () => body! };
}
const req = (ae?: string) => ({ headers: ae === undefined ? {} : { "accept-encoding": ae } });
const big = { rows: Array.from({ length: 2000 }, (_, i) => ({ account_number: `A${i}`, lat: 41.9, lon: -87.8 })) };

describe("acceptsGzip", () => {
  it.each([
    ["gzip, deflate, br", true],
    ["br;q=1.0, gzip;q=0.8", true],
    ["*", true],
    ["gzip;q=0", false],
    ["gzip;q=0, *", false],
    ["identity, *;q=0", false],
    ["identity", false],
    ["", false],
  ])("%s → %s", (ae, want) => {
    expect(acceptsGzip(req(ae))).toBe(want);
  });
  it("no header → false", () => expect(acceptsGzip(req())).toBe(false));
});

describe("sendJson", () => {
  it("gzips a large body when the client accepts gzip", async () => {
    const f = fakeRes();
    await sendJson(req("gzip"), f.res, big);
    expect(f.headers["content-encoding"]).toBe("gzip");
    expect(f.headers["vary"]).toBe("Accept-Encoding");
    expect(Number(f.headers["content-length"])).toBe(f.body().length);
    expect(JSON.parse(gunzipSync(f.body()).toString())).toEqual(big);
  });

  it("sends plain JSON when the client doesn't accept gzip", async () => {
    const f = fakeRes();
    await sendJson(req(), f.res, big);
    expect(f.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(f.body().toString())).toEqual(big);
  });

  it("doesn't gzip a small body", async () => {
    const f = fakeRes();
    const small = { cells: [], count: 0 };
    expect(JSON.stringify(small).length).toBeLessThan(MIN_GZIP_BYTES);
    await sendJson(req("gzip"), f.res, small);
    expect(f.headers["content-encoding"]).toBeUndefined();
    expect(f.headers["content-type"]).toMatch(/^application\/json/);
    expect(JSON.parse(f.body().toString())).toEqual(small);
  });
});
