// Shared request guards for the data routes: a per-actor rate limit, a
// client-safe error message, and baseline security headers.
import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { actorFrom } from "./appState";
import { rateLimiter } from "./feedback";

// Per actor (the Apps proxy's X-Forwarded-User), per replica. Stops a stuck
// client or a script from fanning out warehouse statements; not a quota.
export function limitPerActor(limit: number, windowMs = 60_000) {
  const allow = rateLimiter(limit, windowMs);
  return (req: Request, res: Response, next: NextFunction): void => {
    const actor = actorFrom(req) ?? `ip:${req.ip ?? "unknown"}`;
    if (!allow(actor)) {
      res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
      res.status(429).json({ error: "Too many requests. Wait a minute and try again." });
      return;
    }
    next();
  };
}

// Upstream errors carry Databricks response bodies (SQL text, table and column
// names, sometimes data). Log them server-side; send the browser only this.
export function publicError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|\b403\b/.test(m)) {
    return "You don't have access to the data behind this view. Ask the demo owner for access.";
  }
  return "Something went wrong loading this view. Try again.";
}

// Baseline headers for every response. The CSP is deliberately narrow: it
// limits where images (and so data-in-a-URL exfiltration from rendered
// markdown) can load from, and who may frame or post to the app, without
// constraining the map's scripts, styles, workers or WebGL.
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "img-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  next();
}

// Genie questions longer than this are rejected before they reach Genie.
export const QUESTION_MAX = 2000;

// Focus sessions are keyed by a client-minted id. Scope it to the signed-in
// actor so one viewer can never write, clear or read another's cohort by
// sending their id: the stored id is a hash of (actor, client id). Stateless,
// so every replica agrees. No actor (outside the Apps proxy) → no session.
export function scopedSessionId(req: Request, sid: unknown): string | undefined {
  if (typeof sid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sid)) return undefined;
  const actor = actorFrom(req);
  if (!actor) return undefined;
  return "s" + createHash("sha256").update(`${actor}\u0000${sid}`).digest("hex").slice(0, 40);
}
