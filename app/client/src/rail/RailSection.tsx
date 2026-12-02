// Building blocks for the rail's panels: a collapsible section, KPI tones,
// and proportion bars.
import { useState, type ReactNode } from "react";
import type { GroupDistBucket } from "./useGroupAnalytics";

// ────────────────────────────────────────────────────────────────────
// KPI strip — viewport-reactive scorecard for the active context
// ────────────────────────────────────────────────────────────────────

export type KpiTone = "good" | "warn" | "bad" | "neutral";

// Threshold-based tone so the strip reads the *meaning* of each number rather
// than painting a fixed color regardless of value. Red is reserved for
// genuinely bad numbers; healthy slices read green, so a CCO looking at a good
// neighborhood doesn't see a wall of alarm. Thresholds are bracketed around
// the territory-wide averages (payment stress ≈27%, dissatisfaction ≈18%,
// digital adoption ≈36, outage ≈96 min/cust) so the macro view lands in amber
// and individual areas swing green↔red as they actually differ.

// Higher value = worse (payment stress, dissatisfaction, outage minutes).
export function toneHigherWorse(v: number, goodMax: number, badMin: number): KpiTone {
  if (v <= goodMax) return "good";
  if (v >= badMin) return "bad";
  return "warn";
}
// Higher value = better (digital adoption).
export function toneHigherBetter(v: number, goodMin: number, badMax: number): KpiTone {
  if (v >= goodMin) return "good";
  if (v <= badMax) return "bad";
  return "warn";
}


// Collapsible card used to stack the inspector's many sections. Each remembers
// its own open state so the user can tailor the rail to what they care about.
export function Section({ title, subtitle, defaultOpen = true, children }: {
  title: string; subtitle?: string; defaultOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="card cell-drill-section inspector-section">
      <button type="button" className="inspector-section-head" onClick={() => setOpen((o) => !o)}>
        <span className="inspector-section-title">
          {title}{subtitle && <span className="inspector-section-sub"> · {subtitle}</span>}
        </span>
        <span className="inspector-section-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="inspector-section-body">{children}</div>}
    </div>
  );
}

// A categorical breakdown rendered as labeled proportion bars.
export function DistBars({ label, items, total }: {
  label: string; items: { label: string; n: number }[]; total: number;
}) {
  return (
    <div className="dist-group">
      <div className="dist-group-label">{label}</div>
      {items.map((it) => {
        const pct = total ? Math.round((it.n / total) * 100) : 0;
        return (
          <div key={it.label} className="dist-row">
            <div className="dist-name">{it.label}</div>
            <div className="dist-track"><span className="dist-fill" style={{ width: `${pct}%` }} /></div>
            <div className="dist-pct">{pct}%</div>
          </div>
        );
      })}
    </div>
  );
}

// Human-readable label for a raw distribution bucket value.
export function prettyBucket(s: string): string {
  if (!s || s === "Unknown") return "Unknown";
  if (/^(under|over)_\d+k$/.test(s)) { const [p, a] = s.split("_"); return `${p === "under" ? "Under" : "Over"} $${a}`; }
  if (/^\d+k_\d+k$/.test(s)) return `$${s.replace("_", "–")}`;   // 25k_50k → $25k–50k
  if (/^\d+_plus$/.test(s)) return s.replace("_plus", "+");      // 65_plus → 65+
  if (/^\d+_\d+$/.test(s)) return s.replace("_", "–");           // 35_44 → 35–44
  let out = s.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2"); // snake + camel → spaced
  if (/^[a-z]+$/.test(s)) out = out.charAt(0).toUpperCase() + out.slice(1); // high → High
  return out;
}

// A server distribution rendered as proportion bars (prettified labels). Hidden
// when the dimension is empty.
export function ServerDist({ label, buckets, total }: { label: string; buckets?: GroupDistBucket[]; total: number }) {
  if (!buckets || buckets.length === 0) return null;
  return <DistBars label={label} items={buckets.map((b) => ({ label: prettyBucket(b.bucket), n: b.n }))} total={total} />;
}
