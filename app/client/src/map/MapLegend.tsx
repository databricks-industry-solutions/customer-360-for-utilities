import type { Grain } from "../subject";
import { NUMERIC_LEGEND_GRADIENT, NUMERIC_LEGEND_GRADIENT_REVERSED, THEME_PALETTE, PROGRAM_ADOPTION_PALETTE, type LayerSpec } from "../mapConstants";
import { fmtNum } from "../format";

// ────────────────────────────────────────────────────────────────────
// Legend
// ────────────────────────────────────────────────────────────────────

export interface ProgramLegend {
  derComparison: boolean;
  derLabel: string | null;
  counts: { enrolledDetected: number; detectedOnly: number; enrolledOnly: number; neither: number };
}

export function MapLegend({ layer, grain, minVal, maxVal, maxClamped = false, unmappedPct, program, dots, live }: {
  layer: LayerSpec; grain: Grain; minVal: number; maxVal: number;
  // Some small hexes are above maxVal (painted at the top colour).
  maxClamped?: boolean; unmappedPct?: number; program?: ProgramLegend | null;
  // When dots are the view (non-program), they're colored per-customer by the
  // active metric — so the legend shows that metric's own scale, not the hex
  // choropleth rate. `attention` flags the composite-score fallback.
  dots?: { label: string; unit: string; min: number; max: number; reversed: boolean; attention: boolean } | null;
  // Active outages (live) layer: red = currently out, amber = critical-care out,
  // orange marker = open incident. Counts are for the current viewport.
  live?: { dotsVisible: boolean; outInView: number; incidents: number } | null;
}) {
  if (live) {
    return (
      <div className="map-legend" data-tour="legend">
        <div className="map-legend-title">
          {layer.label}
          <span className="map-legend-sub"> · real-time OMS snapshot</span>
        </div>
        {live.dotsVisible ? (
          <div className="map-legend-adoption">
            <div className="legend-adopt-row">
              <span className="legend-swatch" style={{ background: "#ef4444" }} />
              <span className="legend-adopt-label">Currently out of power</span>
              <span className="legend-adopt-count">{fmtNum(live.outInView)}</span>
            </div>
            <div className="legend-adopt-row">
              <span className="legend-swatch" style={{ background: "#ffcd28" }} />
              <span className="legend-adopt-label">Critical-care · priority restore</span>
              <span className="legend-adopt-count" />
            </div>
            <div className="legend-adopt-row">
              <span className="legend-swatch" style={{ background: "#f97316" }} />
              <span className="legend-adopt-label">Open incident (marker)</span>
              <span className="legend-adopt-count">{fmtNum(live.incidents)}</span>
            </div>
          </div>
        ) : (
          <>
            <div className="legend-bar" style={{ background: `linear-gradient(to right, ${NUMERIC_LEGEND_GRADIENT})` }} />
            <div className="legend-axis">
              <span>{fmtNum(minVal, 0)}%</span>
              <span>{fmtNum(maxVal, 0)}% out</span>
            </div>
            <div className="map-legend-foot">{fmtNum(live.incidents)} open incidents</div>
          </>
        )}
      </div>
    );
  }
  if (dots && !program) {
    const gradient = dots.reversed ? NUMERIC_LEGEND_GRADIENT_REVERSED : NUMERIC_LEGEND_GRADIENT;
    return (
      <div className="map-legend" data-tour="legend">
        <div className="map-legend-title">
          {dots.label}
          <span className="map-legend-sub"> · {dots.attention ? "composite score" : grain === "premise" && (layer.supportedGrains ?? ['premise', 'customer']).includes('premise') ? "per premise · 90d" : "per customer · 90d"}</span>
        </div>
        <div className="legend-bar" style={{ background: `linear-gradient(to right, ${gradient})` }} />
        <div className="legend-axis">
          {dots.attention
            ? (<><span>Routine</span><span>Needs attention</span></>)
            : (<><span>{fmtNum(dots.min, 0)}{dots.unit}</span><span>{fmtNum(dots.max, 0)}{dots.unit}</span></>)}
        </div>
      </div>
    );
  }
  // Program-adoption lens (dots showing): adoption is binary, so the legend is
  // categorical — not a gradient. When the program has a DER signal we also
  // show the enrolled-vs-detected discrepancy categories.
  if (program) {
    const der = program.derLabel || "device";
    const c = program.counts;
    // Every row leads with the enrollment state (Enrolled / Not enrolled) so
    // the two "Enrolled ·" rows group above the two "Not enrolled ·" rows and
    // read in parallel — the device-signal clause is always second.
    const chips = program.derComparison
      ? [
          { color: PROGRAM_ADOPTION_PALETTE.enrolledDetected, label: `Enrolled · ${der} detected`,       n: c.enrolledDetected },
          { color: PROGRAM_ADOPTION_PALETTE.enrolledOnly,     label: `Enrolled · no ${der} detected`,    n: c.enrolledOnly },
          { color: PROGRAM_ADOPTION_PALETTE.detectedOnly,     label: `Not enrolled · ${der} detected`,   n: c.detectedOnly },
          { color: PROGRAM_ADOPTION_PALETTE.neither,          label: `Not enrolled · no ${der} detected`, n: c.neither },
        ]
      : [
          { color: PROGRAM_ADOPTION_PALETTE.enrolledDetected, label: "Enrolled", n: c.enrolledDetected + c.enrolledOnly },
          { color: PROGRAM_ADOPTION_PALETTE.neither,          label: "Not enrolled", n: c.detectedOnly + c.neither },
        ];
    return (
      <div className="map-legend" data-tour="legend">
        <div className="map-legend-title">
          {layer.label}
          {program.derComparison && <span className="map-legend-sub"> · vs {der} detected</span>}
        </div>
        <div className="map-legend-adoption">
          {chips.map((ch) => (
            <div key={ch.label} className="legend-adopt-row">
              <span className="legend-swatch" style={{ background: ch.color }} />
              <span className="legend-adopt-label">{ch.label}</span>
              <span className="legend-adopt-count">{fmtNum(ch.n)}</span>
            </div>
          ))}
        </div>
        <div className="map-legend-foot">In view</div>
      </div>
    );
  }
  if (layer.kind === "categorical") {
    const themes = Object.entries(THEME_PALETTE).filter(([k]) => k !== "none");
    return (
      <div className="map-legend" data-tour="legend">
        <div className="map-legend-title">{layer.label}</div>
        <div className="map-legend-categorical">
          {themes.map(([key, color]) => (
            <div key={key} className="legend-chip">
              <span className="legend-swatch" style={{ background: color }} />
              <span>{key.replace(/_/g, " ")}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }
  const gradient = layer.kind === "numeric_reversed"
    ? NUMERIC_LEGEND_GRADIENT_REVERSED
    : NUMERIC_LEGEND_GRADIENT;
  // A "rate per X" metric (unitNote set) reads the unit once in the title and
  // shows bare axis numbers — so we don’t repeat e.g. "/1K (90d)" on every tick.
  const axisUnit = layer.unitNote ? "" : layer.unit;
  // Complaint volume re-grains at premise grain — reflect that in the unit note.
  const effectiveUnitNote = (layer.id === "complaints_per_1k" && grain === "premise")
    ? "per 1,000 premises · 90d"
    : layer.unitNote;
  // Bucket-2 layers (customer-native, no premise truth): their supportedGrains
  // locks them to customer, so this note only appears in edge-case races. Keep it
  // as a backstop.
  const showCustomerAttributedNote = layer.customerAttributed && grain !== "customer";
  // Complaint volume at premise grain: a few complaints have no premise_id.
  // Show the live fraction so the legend is honest about coverage.
  const showUnmappedNote = layer.id === "complaints_per_1k" && grain === "premise" && (unmappedPct ?? 0) > 0;
  return (
    <div className="map-legend" data-tour="legend">
      <div className="map-legend-title">
        {layer.label}
        {effectiveUnitNote && <span className="map-legend-sub"> · {effectiveUnitNote}</span>}
      </div>
      <div className="legend-bar" style={{ background: `linear-gradient(to right, ${gradient})` }} />
      <div className="legend-axis">
        <span>{fmtNum(minVal, 1)}{axisUnit}</span>
        <span>{fmtNum(maxVal, 1)}{axisUnit}{maxClamped ? "+" : ""}</span>
      </div>
      {showCustomerAttributedNote && (
        <div className="map-legend-foot">Always per customer — complaints aren’t re-scoped to {grain === "premise" ? "premises" : "accounts"}</div>
      )}
      {showUnmappedNote && (
        <div className="map-legend-foot">~{unmappedPct}% of complaints in view couldn’t be pinned to a specific address</div>
      )}
    </div>
  );
}
