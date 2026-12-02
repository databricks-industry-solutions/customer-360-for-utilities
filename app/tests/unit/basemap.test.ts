import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { archiveHandler, BasemapStore, manifestHandler, parseRange, registerBasemap, type BasemapSource } from "../../server/basemap";

const sha = (c: string) => c.repeat(64);
const tick = () => new Promise((r) => setTimeout(r, 0));
function manifest(regionSha = sha("a"), regionBytes = 10) {
  return {
    build: "20261114.pmtiles",
    archives: {
      region: { file: `region-${regionSha.slice(0, 16)}.pmtiles`, bytes: regionBytes, sha256: regionSha, bbox: [-88.6, 41.2, -87.2, 42.5], maxzoom: 15 },
      overview: { file: `overview-${sha("b").slice(0, 16)}.pmtiles`, bytes: 4, sha256: sha("b"), bbox: [-125, 24, -66, 50], maxzoom: 6 },
    },
  };
}

function fakeSource(state: { manifest: unknown | null; files: Record<string, Buffer>; fail?: boolean; reads?: number }): BasemapSource {
  return {
    async readManifest() {
      if (state.fail) throw new Error("volume down");
      return state.manifest;
    },
    async readFile(file) {
      state.reads = (state.reads ?? 0) + 1;
      const b = state.files[file];
      if (!b) throw new Error(`missing ${file}`);
      return b;
    },
  };
}

function filesFor(m: ReturnType<typeof manifest>, region = Buffer.from("0123456789")) {
  return { [m.archives.region.file]: region, [m.archives.overview.file]: Buffer.from("OVER") };
}

function fakeRes() {
  const r: { statusCode: number; headers: Record<string, string>; body: unknown } = { statusCode: 200, headers: {}, body: undefined };
  const res = {
    status(c: number) { r.statusCode = c; return res; },
    setHeader(k: string, v: string) { r.headers[k.toLowerCase()] = v; return res; },
    json(b: unknown) { r.body = b; return res; },
    end(b?: unknown) { r.body = b; return res; },
  };
  return { res: res as unknown as Response, r };
}
const req = (params: Record<string, string>, headers: Record<string, string> = {}) => ({ params, headers }) as unknown as Request;

describe("parseRange", () => {
  it("parses closed, open and suffix ranges", () => {
    expect(parseRange("bytes=0-3", 10)).toEqual({ start: 0, end: 3 });
    expect(parseRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-4", 10)).toEqual({ start: 6, end: 9 });
    expect(parseRange("bytes=5-999", 10)).toEqual({ start: 5, end: 9 });
  });
  it("rejects unsatisfiable ranges and ignores unusable headers", () => {
    expect(parseRange("bytes=10-12", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=5-2", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
  });
});

describe("BasemapStore", () => {
  it("returns null with a reason before the refresh job has run", async () => {
    const store = new BasemapStore(fakeSource({ manifest: null, files: {} }));
    expect(await store.get()).toBeNull();
    expect(store.status().error).toMatch(/basemap_refresh/);
  });

  it("loads both archives, then serves them without re-reading", async () => {
    const m = manifest();
    const state = { manifest: m, files: filesFor(m), reads: 0 };
    const store = new BasemapStore(fakeSource(state));
    const b = await store.get();
    expect(b?.archives.region?.toString()).toBe("0123456789");
    await store.get();
    expect(state.reads).toBe(2);
  });

  it("rejects an archive whose size disagrees with the manifest", async () => {
    const m = manifest(sha("a"), 99);
    const store = new BasemapStore(fakeSource({ manifest: m, files: filesFor(m) }));
    expect(await store.get()).toBeNull();
    expect(store.status().error).toMatch(/manifest says 99/);
  });

  it("swaps to a new build on reload and keeps the old one when a reload fails", async () => {
    let t = 0;
    const m1 = manifest();
    const state: { manifest: unknown; files: Record<string, Buffer>; fail?: boolean } = { manifest: m1, files: filesFor(m1) };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 100, retryMs: 100, now: () => t });
    t = 1;
    expect((await store.get())?.manifest.build).toBe("20261114.pmtiles");

    state.fail = true;
    t = 200;
    await store.get(); // background reload starts and fails
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get())?.archives.region?.toString()).toBe("0123456789");

    state.fail = false;
    const m2 = manifest(sha("c"), 3);
    state.manifest = m2;
    state.files = filesFor(m2, Buffer.from("NEW"));
    t = 400;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get())?.archives.region?.toString()).toBe("NEW");
  });
});

describe("BasemapStore retry and wait", () => {
  it("retries a failed reload after retryMs, not reloadMs", async () => {
    let t = 0;
    const m1 = manifest();
    const state: { manifest: unknown; files: Record<string, Buffer>; fail?: boolean } = { manifest: m1, files: filesFor(m1) };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 1000, retryMs: 10, now: () => t });
    t = 1;
    await store.get();
    state.fail = true;
    t = 1001;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.status().error).toBe("volume down");
    state.fail = false;
    const m2 = manifest(sha("d"), 3);
    state.manifest = m2;
    state.files = filesFor(m2, Buffer.from("NEW"));
    t = 1012; // retryMs after the failure, far short of reloadMs
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get())?.archives.region?.toString()).toBe("NEW");
  });

  it("clears a reload error once the same build reads cleanly again", async () => {
    let t = 0;
    const m = manifest();
    const state: { manifest: unknown; files: Record<string, Buffer>; fail?: boolean } = { manifest: m, files: filesFor(m) };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 100, retryMs: 10, now: () => t });
    t = 1;
    await store.get();
    state.fail = true;
    t = 101;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.status().error).toBe("volume down");
    state.fail = false;
    t = 112;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.status().error).toBeNull();
  });

  it("caps how long a request waits for the first load", async () => {
    const slow: BasemapSource = { readManifest: () => new Promise(() => {}), readFile: () => new Promise(() => {}) };
    const store = new BasemapStore(slow, { firstLoadWaitMs: 5 });
    expect(await store.get()).toBeNull();
    expect(store.status().loading).toBe(true);
  });
});

describe("terrain archives", () => {
  const withTerrain = () => {
    const m = manifest();
    return {
      ...m,
      archives: {
        ...m.archives,
        "terrain-region": { file: `terrain-region-${sha("e").slice(0, 16)}.pmtiles`, bytes: 3, sha256: sha("e"), bbox: [-88.6, 41.2, -87.2, 42.5], maxzoom: 12, elevation: [172, 278] },
        "terrain-overview": { file: `terrain-overview-${sha("f").slice(0, 16)}.pmtiles`, bytes: 2, sha256: sha("f"), bbox: [-125, 24, -66, 50], maxzoom: 6 },
      },
    };
  };

  it("loads and serves them when the manifest lists them", async () => {
    const m = withTerrain();
    const files = { ...filesFor(m), [m.archives["terrain-region"].file]: Buffer.from("DEM"), [m.archives["terrain-overview"].file]: Buffer.from("DO") };
    const store = new BasemapStore(fakeSource({ manifest: m, files }));
    await store.get();
    await tick(); // terrain loads just after streets start serving
    const { res, r } = fakeRes();
    await archiveHandler(store)(req({ name: "terrain-region" }, { range: "bytes=1-2" }), res);
    expect([r.statusCode, Buffer.from(r.body as Buffer).toString(), r.headers.etag]).toEqual([206, "EM", `"${sha("e")}"`]);
    const man = fakeRes();
    await manifestHandler(store)(req({}), man.res);
    expect(Object.keys((man.r.body as { archives: object }).archives)).toEqual(["region", "overview", "terrain-region", "terrain-overview"]);
    expect((man.r.body as { archives: Record<string, unknown> }).archives["terrain-region"]).toEqual({ bbox: [-88.6, 41.2, -87.2, 42.5], maxzoom: 12, elevation: [172, 278] });
  });

  it("404s terrain and leaves it out of the manifest when the build has none", async () => {
    const m = manifest();
    const store = new BasemapStore(fakeSource({ manifest: m, files: filesFor(m) }));
    const { res, r } = fakeRes();
    await archiveHandler(store)(req({ name: "terrain-region" }), res);
    expect(r.statusCode).toBe(404);
    const man = fakeRes();
    await manifestHandler(store)(req({}), man.res);
    expect(Object.keys((man.r.body as { archives: object }).archives)).toEqual(["region", "overview"]);
  });

  it("serves streets when terrain fails, reusing the streets archives on the retry", async () => {
    let t = 0;
    const m = withTerrain();
    const files: Record<string, Buffer> = filesFor(m);
    const state = { manifest: m as unknown, files, reads: 0 };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 1000, retryMs: 10, now: () => t });
    t = 1;
    const b = await store.get();
    expect(b?.archives.region?.toString()).toBe("0123456789");
    await tick();
    expect((await store.get())?.manifest.archives["terrain-region"]).toBeUndefined();
    expect(store.status().error).toMatch(/^terrain: missing/);
    files[m.archives["terrain-region"].file] = Buffer.from("DEM");
    files[m.archives["terrain-overview"].file] = Buffer.from("DO");
    const readsBefore = state.reads;
    t = 12;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    const after = await store.get();
    expect(after?.archives["terrain-region"]?.toString()).toBe("DEM");
    expect(state.reads - readsBefore).toBe(2); // only the two terrain files
    expect(store.status().error).toBeNull();
  });

  it("answers with streets on first load while terrain is still reading", async () => {
    const m = withTerrain();
    const files = filesFor(m);
    const slowTerrain: BasemapSource = {
      readManifest: async () => m,
      readFile: (f) => (f.startsWith("terrain-") ? new Promise(() => {}) : Promise.resolve(files[f])),
    };
    const store = new BasemapStore(slowTerrain, { firstLoadWaitMs: 1000 });
    const b = await store.get();
    expect(b?.archives.region?.toString()).toBe("0123456789");
    expect(b?.manifest.archives["terrain-region"]).toBeUndefined();
  });

  it("picks up a changed elevation range with unchanged files", async () => {
    let t = 0;
    const m = withTerrain();
    const files = { ...filesFor(m), [m.archives["terrain-region"].file]: Buffer.from("DEM"), [m.archives["terrain-overview"].file]: Buffer.from("DO") };
    const state = { manifest: m as unknown, files };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 10, now: () => t });
    t = 1;
    await store.get();
    await tick();
    state.manifest = { ...m, archives: { ...m.archives, "terrain-region": { ...m.archives["terrain-region"], elevation: [100, 300] } } };
    t = 12;
    await store.get();
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get())?.manifest.archives["terrain-region"]?.elevation).toEqual([100, 300]);
  });

  it("drops an unpaired or malformed terrain entry and serves streets", async () => {
    const lone = withTerrain();
    delete (lone.archives as Partial<typeof lone.archives>)["terrain-overview"];
    const bad = withTerrain();
    (bad.archives["terrain-region"] as { elevation: number[] }).elevation = [300, 100];
    for (const m of [lone, bad]) {
      const store = new BasemapStore(fakeSource({ manifest: m, files: filesFor(m) }));
      const b = await store.get();
      await tick();
      expect(b?.archives.region?.toString()).toBe("0123456789");
      expect(Object.keys((await store.get())!.archives)).toEqual(["region", "overview"]);
      expect(store.status().error).toBeNull();
    }
  });

  it("stops retrying a failing terrain read after a few attempts", async () => {
    let t = 0;
    const m = withTerrain();
    const state = { manifest: m as unknown, files: filesFor(m), reads: 0 };
    const store = new BasemapStore(fakeSource(state), { reloadMs: 100_000, retryMs: 10, now: () => t });
    for (let i = 0; i < 6; i++) {
      t = 1 + i * 11;
      await store.get();
      await tick();
    }
    // The 2 streets files once, then TERRAIN_RETRIES (3) terrain attempts of 2 files each.
    expect(state.reads).toBe(2 + 3 * 2);
    expect(store.status().error).toMatch(/^terrain:/);
  });
});

describe("registerBasemap", () => {
  it("doesn't throw without a catalog/schema; its routes answer 503", async () => {
    const saved = { c: process.env.DATABRICKS_CATALOG, s: process.env.DATABRICKS_SCHEMA };
    delete process.env.DATABRICKS_CATALOG;
    const routes: Record<string, (req: Request, res: Response) => Promise<void>> = {};
    try {
      const fakeApp = { get: (path: string, h: (req: Request, res: Response) => Promise<void>) => { routes[path] = h; } };
      expect(() => registerBasemap({ extend: (fn) => fn(fakeApp as never) })).not.toThrow();
    } finally {
      process.env.DATABRICKS_CATALOG = saved.c;
      process.env.DATABRICKS_SCHEMA = saved.s;
    }
    const { res, r } = fakeRes();
    await routes["/api/basemap/manifest"](req({}), res);
    expect(r.statusCode).toBe(503);
  });
});

describe("handlers", () => {
  const m = manifest();
  const store = () => new BasemapStore(fakeSource({ manifest: m, files: filesFor(m) }));

  it("serves a Range as 206 with Content-Range and the build's ETag", async () => {
    const { res, r } = fakeRes();
    await archiveHandler(store())(req({ name: "region" }, { range: "bytes=2-5" }), res);
    expect(r.statusCode).toBe(206);
    expect(r.headers["content-range"]).toBe("bytes 2-5/10");
    expect(r.headers.etag).toBe(`"${sha("a")}"`);
    expect(Buffer.from(r.body as Buffer).toString()).toBe("2345");
  });

  it("serves the whole archive, 304s a matching ETag, 416s past the end", async () => {
    const s = store();
    const full = fakeRes();
    await archiveHandler(s)(req({ name: "overview" }), full.res);
    expect([full.r.statusCode, Buffer.from(full.r.body as Buffer).toString()]).toEqual([200, "OVER"]);
    const cached = fakeRes();
    await archiveHandler(s)(req({ name: "overview" }, { "if-none-match": `"${sha("b")}"` }), cached.res);
    expect(cached.r.statusCode).toBe(304);
    const past = fakeRes();
    await archiveHandler(s)(req({ name: "overview" }, { range: "bytes=10-20" }), past.res);
    expect([past.r.statusCode, past.r.headers["content-range"]]).toEqual([416, "bytes */4"]);
  });

  it("404s unknown archive names and 503s before the first build", async () => {
    const unknown = fakeRes();
    await archiveHandler(store())(req({ name: "planet" }), unknown.res);
    expect(unknown.r.statusCode).toBe(404);
    const empty = new BasemapStore(fakeSource({ manifest: null, files: {} }));
    const none = fakeRes();
    await manifestHandler(empty)(req({}), none.res);
    expect(none.r.statusCode).toBe(503);
  });

  it("describes the archives without file names or hashes", async () => {
    const { res, r } = fakeRes();
    await manifestHandler(store())(req({}), res);
    expect(r.body).toEqual({
      build: "20261114.pmtiles",
      archives: { region: { bbox: [-88.6, 41.2, -87.2, 42.5], maxzoom: 15 }, overview: { bbox: [-125, 24, -66, 50], maxzoom: 6 } },
    });
  });
});
