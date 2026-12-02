// Shared Playwright fixture: authenticates to the app under test without
// leaking the token. `extraHTTPHeaders` would attach Authorization to EVERY
// request the page makes, including any to another origin, so instead
// the header is added per request, only when the request targets the app's
// own origin (E2E_BASE_URL). Only app-origin requests are routed at all, so
// any other-origin request keeps normal browser caching. Routed
// requests pass through the Node test process, which adds a little latency —
// compare browser timings only between runs using the same auth mode.
import { test as base } from "@playwright/test";

const bearer = process.env.E2E_BEARER_TOKEN;
const appOrigin = process.env.E2E_BASE_URL ? new URL(process.env.E2E_BASE_URL).origin : undefined;

export const test = base.extend({
  context: async ({ context }, use) => {
    if (bearer && appOrigin) {
      await context.route(
        (url) => url.origin === appOrigin,
        (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${bearer}` } }),
      );
    }
    await use(context);
  },
});
export { expect } from "@playwright/test";

// An AppKit SSE stream failed if any event is `event: error`, or any `data:`
// payload is an error object ({type:"error"}, or an `error` / `code` field
// without a result type) — the same cases AppKit's client treats as failures.
export function sseHasError(body: string): boolean {
  if (/^event:\s*error/m.test(body)) return true;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const d = JSON.parse(line.slice(5).trim());
      if (d && typeof d === "object" && (d.type === "error" || (d.type == null && (d.error != null || d.code != null)))) return true;
    } catch {
      // non-JSON data line: not an error object
    }
  }
  return false;
}

