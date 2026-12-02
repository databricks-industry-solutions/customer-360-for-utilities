// The SQL behind a saved focus group, for the My Focus Groups page: the query
// that returns its members (customer_id, plus premise_id when the group is
// pinned to premises). An Ask the Map group is Genie's query as saved; the
// others are written out from their definition the way /api/focus/set builds
// them. A drawn area is matched in the browser against the map's premises,
// so its SQL is the equivalent point-in-polygon test.
import type { FocusDefinition } from "./appState";
import { buildFilterSql } from "./geniePlugin";
import { cohortSpreads } from "../client/src/map/cohort";
import { normalizeCohortSql } from "./cohortSig";

// "a, b, c" broken into lines of `perLine`, indented under an IN (.
function inList(items: string[], perLine: number, indent: string): string {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i += perLine) lines.push(items.slice(i, i + perLine).join(", "));
  return lines.join(`,\n${indent}`);
}

// buildFilterSql's " AND a AND b", one condition per line.
function filterLines(pred: string): string[] {
  return pred.split(" AND ").filter((x) => x.trim()).map((x) => `  AND ${x}`);
}

function grainNote(spreads: boolean): string {
  return spreads
    ? "-- Customer grain: the group is these customers, at all of their premises."
    : "-- Premise grain: the group is exactly these premises.";
}

export function focusGroupSql(def: FocusDefinition, catalog: string, schema: string): string {
  const t = (name: string) => `${catalog}.${schema}.${name}`;
  if (def.kind === "sql") return normalizeCohortSql(def.sql);
  if (def.kind === "filters") {
    return [`SELECT c.customer_id`, `FROM ${t("dim_customer")} c`, `WHERE 1=1`, ...filterLines(buildFilterSql(def.filters))].join("\n");
  }
  if (def.kind === "hexes") {
    const spreads = cohortSpreads("hexes", def.grain ?? null);
    const cells = def.cells.map((c) => `h3_stringtoh3('${c}')`);
    return [
      grainNote(spreads),
      `SELECT DISTINCT b.customer_id${spreads ? "" : ", b.premise_id"}`,
      `FROM ${t("dim_premise_h3")} h3`,
      `JOIN ${t("bridge_account_premise")} b ON b.premise_id = h3.premise_id AND b.is_current`,
      `WHERE h3.h3_res${def.resolution} IN (\n  ${inList(cells, 3, "  ")}\n)`,
    ].join("\n");
  }
  const spreads = cohortSpreads("rows", def.grain ?? null);
  const ring = [...def.polygon, def.polygon[0]].map(([lon, lat]) => `${lon} ${lat}`);
  const lines = [
    grainNote(spreads),
    `SELECT DISTINCT b.customer_id${spreads ? "" : ", b.premise_id"}`,
    `FROM ${t("dim_premise_h3")} h3`,
    `JOIN ${t("bridge_account_premise")} b ON b.premise_id = h3.premise_id AND b.is_current`,
    `JOIN ${t("dim_customer")} c ON c.customer_id = b.customer_id`,
    `WHERE ST_Contains(\n    ST_GeomFromText('POLYGON((\n      ${inList(ring, 4, "      ")}\n    ))'),\n    ST_Point(h3.longitude, h3.latitude))`,
  ];
  if (def.filters) lines.push(...filterLines(buildFilterSql(def.filters)));
  if (def.complaintTheme) {
    lines.push(
      `  AND EXISTS (\n    SELECT 1 FROM ${t("fact_customer_complaints")} cc CROSS JOIN ${t("curated_demo_config")} cfg\n` +
      `    WHERE cc.customer_id = c.customer_id AND cc.sub_category = '${def.complaintTheme}'\n` +
      `      AND cc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date)`,
    );
  }
  return lines.join("\n");
}
