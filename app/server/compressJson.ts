// Gzipped JSON for the large warehouse-direct map responses.
//
// The app sends no compression of its own, and the Databricks Apps proxy
// doesn't add any, so a 35k-dot /api/genie/points response is ~21 MB on the
// wire (~650 B per row of repeated keys). Gzip takes it ~7x smaller (measured: 6.3 → 0.92 MB) at
// level 3 (~30 ms per 6 MB; higher levels cost twice the CPU for a few % more).
// zlib's async gzip runs on the libuv threadpool, so it doesn't block the event loop.

import { gzip } from "node:zlib";
import { promisify } from "node:util";
import type { Request, Response } from "express";

const gzipAsync = promisify(gzip);

// Below this, compression saves too little to be worth the CPU.
export const MIN_GZIP_BYTES = 8 * 1024;

export function acceptsGzip(req: Pick<Request, "headers">): boolean {
  return acceptsEncoding(req, "gzip");
}

// Whether Accept-Encoding allows this content coding (e.g. "gzip", "br").
export function acceptsEncoding(req: Pick<Request, "headers">, coding: string): boolean {
  const ae = req.headers["accept-encoding"];
  const v = Array.isArray(ae) ? ae.join(",") : ae ?? "";
  // q-value per coding; an explicit entry wins over "*" (RFC 9110 §12.5.3),
  // and q=0 means "not acceptable".
  const q: Record<string, number> = {};
  for (const part of v.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    q[name] = qp === undefined ? 1 : Number(qp.slice(2)) || 0;
  }
  const v2 = q[coding] ?? q["*"];
  return v2 !== undefined && v2 > 0;
}

export async function sendJson(req: Pick<Request, "headers">, res: Response, body: unknown): Promise<void> {
  const json = Buffer.from(JSON.stringify(body));
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Vary", "Accept-Encoding");
  if (json.length < MIN_GZIP_BYTES || !acceptsGzip(req)) {
    res.setHeader("Content-Length", String(json.length));
    res.end(json);
    return;
  }
  const gz = await gzipAsync(json, { level: 3 });
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Content-Length", String(gz.length));
  res.end(gz);
}
