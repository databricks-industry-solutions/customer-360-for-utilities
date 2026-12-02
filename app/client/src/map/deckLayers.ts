// The deck.gl overlay: customer dots (binary attributes), a Genie answer's
// matched customers, the live-outage dots and incidents, the drill halo and
// the drawn selection shape; and the tooltip for each.
import { ScatterplotLayer, PolygonLayer } from "@deck.gl/layers";
import type { InspectorSubject } from "../PremiseInspector";
import type { Grain } from "../subject";
import type { ActiveOutageIncidentRow, ActiveOutagePointRow, PointRow } from "../mapTypes";
import {
  CUSTOMER_DOT_RADIUS,
  CUSTOMER_DOT_MAX_PX,
  colorForValue,
  dotMinPixelsForZoom,
  dotOpacityForZoom,
  type LayerSpec,
} from "../mapConstants";
import { bool, fmtDuration, fmtNum, numOrZero } from "../format";
import { type DotNum as DotNumField, type DotSet, type TerritoryOutagePoint, dotCode, dotFlag } from "./dots";
import type { TerritoryClient } from "./useTerritory";

// The dots' binary data: positions from the DotSet, colour and radius per dot.
export interface DotAttrs {
  dots: DotSet;
  data: {
    length: number;
    attributes: {
      getPosition: { value: Float64Array; size: number };
      getFillColor: { value: Uint8Array; size: number; normalized: boolean };
      getRadius: { value: Float32Array; size: number };
    };
  };
}

export interface DeckLayerInputs {
  fadeZoom: number;
  dotOpacity: number;
  dotAttrs: DotAttrs;
  drillRingPoints: [number, number][];
  clickDot: (ds: DotSet, k: number) => void;
  selectPremise: (premiseNumber: string) => void;
  selectFromPoint: (o: { account_number: string; premise_number: string; customer_id?: string }, g: Grain) => void;
  isDrillMatch: (d: { account_number: string; premise_number?: string; customer_id?: string }) => boolean;
  selectTool: null | "box" | "lasso";
  shapeToRender: [number, number][] | null;
  genieActive: boolean;
  genieCustomers: PointRow[];
  drillSubject: InspectorSubject | null;
  dotField: keyof PointRow;
  dotReversed: boolean;
  dotScale: { min: number; max: number };
  grain: Grain;
  liveMode: boolean;
  activeOutagePointsCache: (ActiveOutagePointRow | TerritoryOutagePoint)[];
  activeIncidents: ActiveOutageIncidentRow[];
  territoryClientRef: { current: TerritoryClient | null };
}

export function buildDeckLayers({
  fadeZoom, dotOpacity, dotAttrs, drillRingPoints, clickDot, selectPremise, selectFromPoint, isDrillMatch, selectTool, shapeToRender, genieActive, genieCustomers, drillSubject, dotField, dotReversed, dotScale, grain, liveMode, activeOutagePointsCache, activeIncidents, territoryClientRef,
}: DeckLayerInputs): any[] {
  // A blue halo around the drilled customer so the individual focus reads at
  // a glance (paired with dimming every other dot below).
  // Ring all matched dots — a customer-grain selection spans multiple premises,
  // all of which should be outlined (not just the first one found).
  const drillRing = (pts: [number, number][]) => new ScatterplotLayer<[number, number]>({
    id: "drill-highlight",
    data: pts,
    getPosition: (d) => d,
    getFillColor: [0, 0, 0, 0],
    stroked: true,
    getLineColor: [79, 143, 247, 255],
    lineWidthUnits: "pixels",
    getLineWidth: 2.5,
    radiusUnits: "pixels",
    getRadius: 11,
    radiusMinPixels: 9,
    radiusMaxPixels: 13,
    pickable: false,
  });

  const mn = dotScale.min, mx = dotScale.max, span = mx - mn || 1;

  // A Genie answer overrides the zoom tier: render exactly the matched
  // customers as dots at any zoom, colored by the active lens metric.
  const buildGenieLayers = () => {
    const matched = genieCustomers;
    const gDrillPoints = drillSubject ? matched.filter((p) => isDrillMatch(p)) : null;
    const genieLayers: any[] = [
      new ScatterplotLayer<PointRow>({
        id: "genie-dots",
        data: matched,
        getPosition: (d) => [numOrZero(d.longitude), numOrZero(d.latitude)],
        getFillColor: (d) => {
          const [r, g, b] = colorForValue(numOrZero(d[dotField] as number), mn, mx, dotReversed);
          // Dim every dot except the drilled one when an individual is in focus.
          const dim = !!drillSubject && !isDrillMatch(d);
          return [r, g, b, dim ? 40 : 200];
        },
        getRadius: (d) => CUSTOMER_DOT_RADIUS + ((numOrZero(d[dotField] as number) - mn) / span) * CUSTOMER_DOT_RADIUS * 1.6,
        radiusUnits: "pixels",
        radiusMinPixels: 2,
        radiusMaxPixels: 7,
        stroked: false,
        pickable: !selectTool,
        autoHighlight: true,
        highlightColor: [79, 143, 247, 230],
        onClick: (info) => {
          const o = info.object as PointRow | undefined;
          // Dot click resolves to the selected grain's inspector, recording
          // the full identity so a later grain flip re-scopes this selection.
          if (o) selectFromPoint(o, grain);
          return true;
        },
        updateTriggers: { getFillColor: [mn, mx, dotField, dotReversed, drillSubject], getRadius: [mn, mx, dotField] },
      }),
    ];
    if (gDrillPoints && gDrillPoints.length > 0) genieLayers.push(drillRing(gDrillPoints.map((p) => [numOrZero(p.longitude), numOrZero(p.latitude)])));
    return genieLayers;
  };

  // Active outages (live) layer: open-incident markers (visible at every zoom
  // as the storm overview) + currently-out customer dots that fade in as you
  // zoom past the hex → dots hand-off. The "% currently out" hex choropleth is
  // drawn by MapLibre (cells-fill); deck only carries these live overlays.
  const buildLiveLayers = () => {
    const liveLayers: any[] = [];
    const dotOpacity = dotOpacityForZoom(fadeZoom);
    if (dotOpacity > 0 && activeOutagePointsCache.length > 0) {
      liveLayers.push(new ScatterplotLayer<ActiveOutagePointRow | TerritoryOutagePoint>({
        id: "active-out-dots",
        data: activeOutagePointsCache,
        opacity: dotOpacity,
        getPosition: (d) => [numOrZero(d.longitude), numOrZero(d.latitude)],
        // Critical-care customers who are out get an amber dot (priority
        // restoration); everyone else is red.
        getFillColor: (d) => (d.critical_care_flag ? [255, 205, 40, 235] : [239, 68, 68, 225]),
        getRadius: (d) => (d.critical_care_flag ? CUSTOMER_DOT_RADIUS * 1.6 : CUSTOMER_DOT_RADIUS),
        radiusUnits: "pixels",
        radiusMinPixels: 2,
        radiusMaxPixels: 6,
        stroked: false,
        pickable: !selectTool,
        autoHighlight: true,
        highlightColor: [255, 255, 255, 200],
        onClick: (info) => {
          const o = info.object as ActiveOutagePointRow | TerritoryOutagePoint | undefined;
          if (!o) return true;
          if ("premise_number" in o) { selectPremise(o.premise_number); return true; }
          // A territory dot: look its premise up first.
          territoryClientRef.current?.keys([o.row], o.version)
            .then((keys) => { if (keys.premise_number[0]) selectPremise(keys.premise_number[0]); })
            .catch((e) => console.error("[territory] outage dot keys", e));
          return true;
        },
        updateTriggers: { getFillColor: [], getRadius: [] },
      }));
    }
    // Open-incident markers: sized by customers out, red when major-event.
    liveLayers.push(new ScatterplotLayer<ActiveOutageIncidentRow>({
      id: "active-incidents",
      data: activeIncidents,
      getPosition: (d) => [numOrZero(d.centroid_lon), numOrZero(d.centroid_lat)],
      getFillColor: (d) => (bool(d.is_major_event_day) ? [185, 28, 28, 230] : [249, 115, 22, 220]),
      getLineColor: [255, 255, 255, 235],
      stroked: true,
      lineWidthUnits: "pixels",
      getLineWidth: 1.5,
      getRadius: (d) => 8 + Math.sqrt(numOrZero(d.n_customers_out)) * 1.6,
      radiusUnits: "pixels",
      radiusMinPixels: 7,
      radiusMaxPixels: 36,
      pickable: true,
      autoHighlight: true,
      highlightColor: [255, 255, 255, 120],
    }));
    return liveLayers;
  };

  if (genieActive && genieCustomers.length > 0) return buildGenieLayers();
  if (liveMode) return buildLiveLayers();

  // Below the fade window, or before points have loaded, the density cloud
  // (a native MapLibre heatmap) carries the view by itself — deck draws
  // nothing. As we cross DOTS_FADE_START the dots fade in on top of the
  // still-glowing cloud, so the field never has a gap. (`dotOpacity` also
  // covers the pinned Dots/Hexes render modes.)
  // The drawn selection shape renders at any zoom (over dots OR hexes), so the
  // box/lasso is visible while selecting a zoomed-out region too.
  const shapeLayer = shapeToRender && shapeToRender.length >= 2
    ? new PolygonLayer<[number, number][]>({
        id: "selection-shape",
        data: [shapeToRender],
        getPolygon: (d) => d as any,
        filled: true,
        getFillColor: [79, 143, 247, 28],
        stroked: true,
        getLineColor: [79, 143, 247, 220],
        getLineWidth: 2,
        lineWidthUnits: "pixels",
        pickable: false,
      })
    : null;
  const ds = dotAttrs.dots;
  if (dotOpacity <= 0 || ds.n === 0) return shapeLayer ? [shapeLayer] : [];

  const layers: any[] = [
    new ScatterplotLayer({
      id: "customer-dots",
      // Binary attributes (map/dots.ts): positions from the DotSet, colour
      // and radius from dotAttrs, so no per-dot objects exist.
      data: dotAttrs.data,
      // Layer-level opacity drives the cross-fade — a cheap uniform, so the
      // fade costs nothing per frame (no per-point attribute recompute).
      opacity: dotOpacity,
      // Ground-scale radius so density reads correctly at every zoom (see
      // CUSTOMER_DOT_RADIUS_METERS) — radiusMin/MaxPixels still clamp the
      // rendered size in screen space.
      radiusUnits: "meters",
      radiusMinPixels: dotMinPixelsForZoom(fadeZoom),
      radiusMaxPixels: CUSTOMER_DOT_MAX_PX,
      stroked: false,
      // Disable picking while drawing so a drag-release doesn't also
      // fire a dot click → open drill panel.
      pickable: !selectTool,
      autoHighlight: true,
      highlightColor: [79, 143, 247, 230],
      onClick: (info) => {
        if (info.index >= 0 && info.index < ds.n) clickDot(ds, info.index);
        return true;
      },
    }),
  ];
  // Halo all matched dots — a customer-grain selection spans multiple premises.
  if (drillRingPoints.length > 0) layers.push(drillRing(drillRingPoints));
  if (shapeLayer) layers.push(shapeLayer);
  return layers;
}


// Tooltip for deck layers (hex + dots). Heatmap isn't pickable.
export function deckTooltip(
  info: any, dots: DotSet, layer: LayerSpec, dotMetric: LayerSpec["dotMetric"] | null, grain: Grain,
): string | null {
  if (info.layer?.id === "customer-dots") {
    // Binary dots: read the DotSet by index.
    const d = dots;
    const k = info.index as number;
    if (k == null || k < 0 || k >= d.n) return null;
    const nComplaints = numOrZero(d.nums[grain === "premise" ? "premise_complaint_count_90d" : "recent_complaint_count_90d"][k]);
    const metricLine = dotMetric
      ? `${dotMetric.label}: ${fmtNum(numOrZero(d.nums[dotMetric.field as DotNumField][k]), 0)}${dotMetric.unit}`
      : null;
    const tier = dotCode(d, "complaint_risk_tier", k), cat = dotCode(d, "complaint_risk_category", k);
    const tags = [
      dotFlag(d, "payment_stressed", k) ? "payment stress" : null,
      tier === "high" || tier === "elevated" ? `${tier} complaint risk${cat ? ` (${cat})` : ""}` : null,
      dotCode(d, "churn_risk_band", k) === "high" ? "dissatisfied" : null,
      dotFlag(d, "critical_care", k) ? "critical care" : null,
      nComplaints >= 2 ? `${nComplaints} complaints` : null,
    ].filter(Boolean).join(" · ");
    return `${metricLine ? metricLine + "\n" : ""}${dotCode(d, "customer_class", k) ?? ""} · ${dotCode(d, "engagement_tier", k) ?? ""} engagement${tags ? "\n" + tags : ""}`;
  }
  const o = info.object;
  if (!o) return null;
  if (info.layer?.id === "genie-dots") {
    const p = o as PointRow;
    const nComplaints = numOrZero(grain === "premise" ? p.premise_complaint_count_90d : p.recent_complaint_count_90d);
    // Lead with the value the dot is colored by, so the color is legible.
    const metricLine = dotMetric
      ? `${dotMetric.label}: ${fmtNum(numOrZero(p[dotMetric.field as keyof PointRow] as number), 0)}${dotMetric.unit}`
      : null;
    const tags = [
      p.payment_stressed_flag ? "payment stress" : null,
      p.complaint_risk_tier === "high" || p.complaint_risk_tier === "elevated"
        ? `${p.complaint_risk_tier} complaint risk${p.complaint_risk_category ? ` (${p.complaint_risk_category})` : ""}`
        : null,
      p.churn_risk_band === "high" ? "dissatisfied" : null,
      p.critical_care_flag ? "critical care" : null,
      nComplaints >= 2 ? `${nComplaints} complaints` : null,
    ].filter(Boolean).join(" · ");
    return `${metricLine ? metricLine + "\n" : ""}${p.customer_class} · ${p.engagement_tier} engagement${tags ? "\n" + tags : ""}`;
  }
  if (info.layer?.id === "active-incidents") {
    const i = o as ActiveOutageIncidentRow;
    const cc = numOrZero(i.n_critical_care_out) > 0 ? `\n${fmtNum(i.n_critical_care_out)} critical-care` : "";
    return `${fmtNum(i.n_customers_out)} customers out · ${(i.cause_code || "").replace(/_/g, " ")}\nCrew: ${(i.crew_status || "").replace(/_/g, " ")} · ETA ~${fmtDuration(i.eta_minutes)}${cc}`;
  }
  if (info.layer?.id === "active-out-dots") {
    const p = o as ActiveOutagePointRow;
    const cc = p.critical_care_flag ? "\ncritical care · priority restoration" : "";
    return `Out for ${fmtDuration(p.minutes_out_so_far)} · ${(p.cause_code || "").replace(/_/g, " ")}\nCrew: ${(p.crew_status || "").replace(/_/g, " ")}${cc}`;
  }
  if (info.layer?.id === "h3-hex") {
    const v = layer.kind === "categorical"
      ? (o.dominant_theme || "none").replace(/_/g, " ")
      : `${fmtNum(numOrZero(o[layer.property]), 1)}${layer.unit}`;
    return `${fmtNum(numOrZero(o.n_customers))} customers · ${layer.label}: ${v}`;
  }
  return null;
}
