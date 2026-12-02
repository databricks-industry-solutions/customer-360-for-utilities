// The Documentation pages: workspace links (client/src/docs/workspaceLinks.ts)
// and every link written in the markdown.
import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { firstSentence, linkTarget, resolveWs, tierOf, type WorkspaceResources } from "../../client/src/docs/workspaceLinks";
import { TOPICS } from "../../client/src/docs/pages";
import { NAV_ITEMS } from "../../client/src/nav/navConfig";

const HOST = "https://ws.example.com";
const ws: WorkspaceResources = {
  host: HOST,
  workspaceId: "123",
  catalog: "cat",
  schema: "sch",
  servingSchema: "sch_serving",
  feedbackSchema: "sch_feedback",
  warehouseId: "wh1",
  genieSpaceId: "g1",
  appName: "my-app",
  baked: {
    target: "dev",
    jobs: { customer_360_job: { name: "c360_job", url: `${HOST}/jobs/1` } },
    pipelines: { curated: { name: "c360_curated", url: `${HOST}/pipelines/abc` } },
    experiment: { name: "/Users/x/ml_experiment", id: "42" },
    lakebase: { name: "Customer 360", id: "customer-360" },
  },
};

describe("resolveWs", () => {
  it("builds Catalog Explorer, Genie, warehouse, app, MLflow and Lakebase links", () => {
    expect(resolveWs(ws, "schema")).toBe(`${HOST}/explore/data/cat/sch?o=123`);
    expect(resolveWs(ws, "schema/serving")).toBe(`${HOST}/explore/data/cat/sch_serving?o=123`);
    expect(resolveWs(ws, "table/dim_customer")).toBe(`${HOST}/explore/data/cat/sch/dim_customer?o=123`);
    expect(resolveWs(ws, "model/ml_ev_detector")).toBe(`${HOST}/explore/data/models/cat/sch/ml_ev_detector?o=123`);
    expect(resolveWs(ws, "volume/feedback/app_feedback")).toBe(`${HOST}/explore/data/volumes/cat/sch_feedback/app_feedback?o=123`);
    expect(resolveWs(ws, "genie")).toBe(`${HOST}/genie/rooms/g1?o=123`);
    expect(resolveWs(ws, "warehouse")).toBe(`${HOST}/sql/warehouses/wh1?o=123`);
    expect(resolveWs(ws, "app")).toBe(`${HOST}/apps/my-app?o=123`);
    expect(resolveWs(ws, "experiment")).toBe(`${HOST}/ml/experiments/42?o=123`);
    expect(resolveWs(ws, "lakebase")).toBe(`${HOST}/lakebase/projects/customer-360?o=123`);
  });

  it("uses the bundle's own URLs for jobs and pipelines", () => {
    expect(resolveWs(ws, "job/customer_360_job")).toBe(`${HOST}/jobs/1`);
    expect(resolveWs(ws, "pipeline/curated")).toBe(`${HOST}/pipelines/abc`);
    expect(resolveWs(ws, "job/nope")).toBeNull();
  });

  it("returns null for what this deployment doesn't know", () => {
    const bare = { ...ws, baked: null, genieSpaceId: null, workspaceId: null };
    expect(resolveWs(bare, "job/customer_360_job")).toBeNull();
    expect(resolveWs(bare, "experiment")).toBeNull();
    expect(resolveWs(bare, "genie")).toBeNull();
    expect(resolveWs(bare, "schema")).toBe(`${HOST}/explore/data/cat/sch`);
    expect(resolveWs({ ...ws, host: null }, "schema")).toBeNull();
    expect(resolveWs(ws, "bogus")).toBeNull();
    expect(resolveWs(ws, "table/")).toBeNull();
  });

  it("encodes names", () => {
    expect(resolveWs({ ...ws, catalog: "my cat" }, "table/a b")).toBe(`${HOST}/explore/data/my%20cat/sch/a%20b?o=123`);
  });
});

describe("tierOf", () => {
  it("groups tables by prefix", () => {
    expect(tierOf("dim_customer")).toBe("dim_");
    expect(tierOf("event_log_163be371")).toBe("event_log_");
    expect(tierOf("curated_demo_config")).toBe("other");
  });
});

// Every bundle key a ws:job/… or ws:pipeline/… link names must exist.
function bundleKeys(file: string, section: string): Set<string> {
  const text = readFileSync(new URL(`../../../resources/${file}`, import.meta.url), "utf8");
  const keys = new Set<string>();
  let inSection = false;
  for (const line of text.split("\n")) {
    if (/^  [a-z_]+:\s*$/.test(line)) inSection = line.trim() === `${section}:`;
    else if (inSection) {
      const m = line.match(/^    ([a-z0-9_]+):\s*$/);
      if (m) keys.add(m[1]);
    }
  }
  return keys;
}
const JOBS = new Set(["jobs.yml", "app.yml", "lakebase.yml"].flatMap((f) => [...bundleKeys(f, "jobs")]));
const PIPELINES = bundleKeys("pipelines.yml", "pipelines");
const LINK = /\]\(<?([a-z]+:[^)>]*)>?\)/g;

describe("documentation links", () => {
  const pages = TOPICS.filter((t) => t.content !== undefined);
  const links = pages.flatMap((p) => [...p.content!.matchAll(LINK)].map((m) => ({ page: p.id, href: m[1] })));

  it("finds the bundle's jobs and pipelines", () => {
    expect(JOBS.has("customer_360_job")).toBe(true);
    expect(JOBS.has("lakebase_refresh")).toBe(true);
    expect(PIPELINES.has("curated")).toBe(true);
  });

  it("has links to check", () => {
    expect(links.length).toBeGreaterThan(50);
  });

  it.each(["doc:", "app:", "ws:", "ask:"])("every %s link points somewhere real", (scheme) => {
    for (const { page, href } of links.filter((l) => l.href.startsWith(scheme))) {
      const target = href.slice(scheme.length);
      const where = `${page}: ${href}`;
      if (scheme === "doc:") expect(TOPICS.some((t) => t.id === target), where).toBe(true);
      if (scheme === "app:") expect(NAV_ITEMS.some((n) => n.id === target), where).toBe(true);
      if (scheme === "ask:") expect(target.trim().length, where).toBeGreaterThan(10);
      if (scheme === "ws:") {
        const [kind, key] = target.split("/");
        if (kind === "job") expect(JOBS.has(key), where).toBe(true);
        else if (kind === "pipeline") expect(PIPELINES.has(key), where).toBe(true);
        else expect(resolveWs(ws, target), where).not.toBeNull();
      }
    }
  });
});

describe("links as react-markdown hands them over", () => {
  // Render each page the way DocumentationView does and collect the hrefs the
  // link component receives: react-markdown percent-encodes them on the way.
  function renderedHrefs(md: string): string[] {
    const hrefs: string[] = [];
    renderToStaticMarkup(createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm],
      urlTransform: (u: string) => (/^(doc|app|ws|ask):/.test(u) ? u : defaultUrlTransform(u)),
      components: { a: ({ href, children }: { href?: string; children?: ReactNode }) => { if (href) hrefs.push(href); return createElement("span", null, children); } },
      children: md,
    }));
    return hrefs;
  }

  it("each ask: link decodes back to the question as written", () => {
    let n = 0;
    for (const page of TOPICS.filter((t) => t.content)) {
      const written = [...page.content!.matchAll(/\(<ask:([^>]+)>\)/g)].map((m) => m[1]);
      const got = renderedHrefs(page.content!).filter((h) => h.startsWith("ask:")).map((h) => linkTarget(h, "ask:"));
      expect(got, page.id).toEqual(written);
      n += got.length;
    }
    expect(n).toBeGreaterThanOrEqual(12);
    expect(renderedHrefs("[q](<ask:What was SAIFI by month?>)")[0]).toContain("%20");
  });

  it("keeps a malformed escape as written", () => {
    expect(linkTarget("ask:100%", "ask:")).toBe("100%");
  });
});

describe("firstSentence", () => {
  it("stops at the first sentence, not at an abbreviation or line break", () => {
    expect(firstSentence("One row per premise, e.g. a house or unit. Second.")).toBe("One row per premise, e.g. a house or unit.");
    expect(firstSentence("One row per meter\nreplaced in a swap. More text.")).toBe("One row per meter replaced in a swap.");
    expect(firstSentence("No full stop")).toBe("No full stop");
    expect(firstSentence(null)).toBe("");
  });
});
