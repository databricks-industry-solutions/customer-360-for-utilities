// GET /api/demo/cast?lat=&lon=: the demo tour's entities for this dataset,
// read from the Lakebase serving tables. The
// tour hard-codes no ids, so it works on any mirror's generated data. The
// picks are deterministic (ordered by key), so a build always gives the same
// tour, and cached for a while per process.
import type { Application, Request, Response } from "express";
import { type LakebaseQueryable, TIMEOUT_MS, queryWithRetry } from "./entityPlugin";
import { withTimeout } from "./withTimeout";

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const CACHE_MS = 10 * 60_000;

// $1, $2 = the map's starting centre: the solar home nearest it, so the tour
// opens somewhere central.
export function castStatements(schema: string) {
  if (!IDENT_RE.test(schema)) throw new Error(`invalid serving schema ${JSON.stringify(schema)}`);
  const s = `"${schema}"`;
  return {
    // A single-site home the PV detector flags, with no solar on record here
    // or at the customer's other sites.
    pv: `SELECT p.premise_number, p.current_account_number AS account_number,
        m.latitude::float8 AS lat, m.longitude::float8 AS lon
      FROM ${s}.serving_premise_profile_v1 p
      JOIN ${s}.serving_map_premise_v1 m ON m.premise_number = p.premise_number
      WHERE p.pv_likely_flag AND NOT p.pv_on_record AND NOT p.pv_on_record_elsewhere
        AND lower(p.current_customer_class) = 'residential' AND p.customer_current_premises = 1
        AND p.current_account_number IS NOT NULL AND m.latitude IS NOT NULL
      ORDER BY (m.latitude - $1::float8) ^ 2 + ((m.longitude - $2::float8) * cos(radians($1::float8))) ^ 2,
        p.premise_number COLLATE "C"
      LIMIT 1`,
    // The chain customer with the most current sites, and every site it has
    // been linked to (what the drawer's "Show all locations" frames).
    chain: `SELECT a.account_number, a.customer_number,
        (SELECT jsonb_agg(jsonb_build_object('lat', l.latitude::float8, 'lon', l.longitude::float8))
           FROM ${s}.serving_customer_locations_v1 l
          WHERE l.customer_number = a.customer_number AND l.latitude IS NOT NULL) AS sites
      FROM ${s}.serving_account_profile_v1 a
      WHERE a.customer_type = 'commercial_chain' AND a.has_header AND a.current_premises > 1
      ORDER BY a.current_premises DESC, a.customer_number COLLATE "C", a.account_number COLLATE "C"
      LIMIT 1`,
    // The landlord with the largest portfolio, and where its properties are.
    landlord: `SELECT o.owner_number, o.display_name,
        (SELECT jsonb_agg(jsonb_build_object('lat', m.latitude::float8, 'lon', m.longitude::float8))
           FROM ${s}.serving_owner_portfolio_v1 pf
           JOIN ${s}.serving_map_premise_v1 m ON m.premise_number = pf.premise_number
          WHERE pf.owner_number = o.owner_number AND m.latitude IS NOT NULL) AS sites
      FROM ${s}.serving_owner_profile_v1 o
      WHERE o.basis = 'landlord_agreement' AND o.n_premises > 1
      ORDER BY o.n_premises DESC, o.owner_number COLLATE "C"
      LIMIT 1`,
  };
}

type Site = { lat: number; lon: number };
export interface DemoCast {
  pv?: { premise_number: string; account_number: string; at: Site };
  chain?: { account_number: string; customer_number: string; sites: Site[] };
  landlord?: { owner_number: string; display_name: string | null; sites: Site[] };
}

const sites = (v: unknown): Site[] =>
  (Array.isArray(v) ? v : []).map((p) => ({ lat: Number(p?.lat), lon: Number(p?.lon) }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));

// The three picks as the client's Cast; a role with no match is left out.
export function toCast(r: { pv?: Record<string, unknown>; chain?: Record<string, unknown>; landlord?: Record<string, unknown> }): DemoCast {
  const out: DemoCast = {};
  if (r.pv?.premise_number) {
    out.pv = {
      premise_number: String(r.pv.premise_number), account_number: String(r.pv.account_number),
      at: { lat: Number(r.pv.lat), lon: Number(r.pv.lon) },
    };
  }
  const chainSites = sites(r.chain?.sites);
  if (r.chain?.account_number && chainSites.length > 1) {
    out.chain = { account_number: String(r.chain.account_number), customer_number: String(r.chain.customer_number), sites: chainSites };
  }
  const ownerSites = sites(r.landlord?.sites);
  if (r.landlord?.owner_number && ownerSites.length > 1) {
    out.landlord = {
      owner_number: String(r.landlord.owner_number),
      display_name: r.landlord.display_name == null ? null : String(r.landlord.display_name), sites: ownerSites,
    };
  }
  return out;
}

export function demoCastHandler(db: LakebaseQueryable, schema: string, now = () => Date.now()) {
  const st = castStatements(schema);
  const cache = new Map<string, { at: number; cast: DemoCast }>();
  return async (req: Request, res: Response) => {
    const lat = Number(req.query.lat), lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      res.status(400).json({ error: "lat and lon are required." });
      return;
    }
    const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_MS) { res.json(hit.cast); return; }
    const one = async (text: string, params: unknown[]) =>
      (await withTimeout(queryWithRetry(db, text, params), TIMEOUT_MS, "lakebase")).rows[0] as Record<string, unknown> | undefined;
    // Each role on its own: a failed one only skips its chapter.
    const roles = ["pv", "chain", "landlord"] as const;
    const got = await Promise.allSettled([one(st.pv, [lat, lon]), one(st.chain, []), one(st.landlord, [])]);
    const failed = roles.filter((_, i) => got[i].status === "rejected");
    for (const [i, g] of got.entries()) {
      if (g.status === "rejected") console.error(`[demo/cast] ${roles[i]} error:`, g.reason instanceof Error ? g.reason.message : String(g.reason));
    }
    if (failed.length === roles.length) {
      res.status(503).json({ error: "The tour's examples are unavailable right now." });
      return;
    }
    const value = (i: number) => (got[i].status === "fulfilled" ? (got[i] as PromiseFulfilledResult<Record<string, unknown> | undefined>).value : undefined);
    const cast = toCast({ pv: value(0), chain: value(1), landlord: value(2) });
    // A partial answer isn't cached, so the next tour tries the failed roles again.
    if (failed.length === 0) {
      cache.set(key, { at: now(), cast });
      if (cache.size > 20) cache.delete(cache.keys().next().value as string);
    }
    res.json(cast);
  };
}

export function registerDemoCast(server: { extend(fn: (app: Application) => void): void }, db: LakebaseQueryable, schema: string): void {
  let handler: ReturnType<typeof demoCastHandler>;
  try {
    handler = demoCastHandler(db, schema);
  } catch (e) {
    console.error(`[demo/cast] route NOT registered: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  server.extend((app) => { app.get("/api/demo/cast", handler); });
}
