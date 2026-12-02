import type { Grain } from "../subject";
import { formatUnitCount, type CountUnit } from "../units";
import { shortId } from "../PremiseInspector";
import { EMPTY_ROWS } from "../mapTypes";
import { fmtNum, fmtKwh, numOrZero } from "../format";
import { Section, ServerDist, toneHigherWorse, toneHigherBetter, type KpiTone } from "./RailSection";
import type { GroupAnalytics } from "./useGroupAnalytics";
import { ProgramSection } from "./ProgramSection";

// ────────────────────────────────────────────────────────────────────
// FocusPanel — the single right-rail panel. It ALWAYS reflects the focus group:
// the chosen cohort (hex / draw / attributes / words, via focus_set) or, by
// default, the whole service territory. Driven entirely by server analytics
// keyed on the session cohort, so it works at any zoom with no loaded dots.
// ────────────────────────────────────────────────────────────────────
export function FocusPanel({
  data, loading, focusActive, label, grain, onSelectCustomer, onSelectPremise, program,
}: {
  // Group analytics + loading come from the parent's useGroupAnalytics, the same
  // source feeding the top context bar — so the count reveals in lockstep here.
  data: GroupAnalytics | null;
  loading: boolean;
  focusActive: boolean;
  label: string | null;
  // The master grain from the top-level selector — drives the headline and
  // which subject a rail row drills into.
  grain: Grain;
  onSelectCustomer: (id: string) => void;
  onSelectPremise: (premiseNumber: string) => void;
  program?: { programId: string; derLabel: string | null } | null;
}) {
  const eyebrow = focusActive ? (label || "Focus group") : "Service territory";

  if (!data) {
    return (
      <aside className="cell-drill empty">
        {loading ? (
          <div className="empty-state loading">
            <span className="rail-spinner" />
            Loading metrics…
          </div>
        ) : (
          <div className="empty-state">No metrics available.</div>
        )}
      </aside>
    );
  }

  const n = data.n || 0;
  const total = data.total ?? n;
  const distinctCustomers = data.distinctCustomers ?? total;
  // Headline follows the master grain. Account grain maps to distinctCustomers
  // (accounts ≈ customers in the current analytics model; a dedicated
  // distinctAccounts from the server can be added when needed).
  const primaryCount = grain === "customer" ? distinctCustomers : total;
  // Secondary line: show premise count when grain isn't premise and it diverges.
  const secondaryCount = total;
  const secondaryUnit: CountUnit = "premise";
  const grainUnit: CountUnit = grain === "customer" ? "customer" : "premise";
  // Multi-highlight hint: shown when Customer grain lights >1 premise so the
  // user who wanted a single location knows to switch grain.
  const showGrainHint = focusActive && grain === "customer" && distinctCustomers < total;
  const iss = data.issues;
  const pct = (c: number) => (n > 0 ? Math.round((c / n) * 100) : 0);

  const vitals: { label: string; value: string; tone: KpiTone }[] = iss ? [
    { label: "Digital adoption", value: `${fmtNum(iss.avg_digital_adoption, 0)}/100`, tone: toneHigherBetter(iss.avg_digital_adoption, 55, 35) },
    { label: "Outage min/cust",  value: fmtNum(iss.avg_outage_min, 0),                tone: toneHigherWorse(iss.avg_outage_min, 45, 120) },
    // Same count the complaint layer shows at this grain.
    { label: "Complaints 90d",   value: fmtNum(grain === "premise" ? iss.total_complaints_90d_premise : iss.total_complaints_90d, 0), tone: "neutral" },
  ] : [];

  const issueRows = iss ? [
    { label: "Payment stress",  count: iss.payment_stressed, tone: toneHigherWorse(pct(iss.payment_stressed), 18, 35) },
    { label: "Dissatisfied",    count: iss.churn_high,       tone: toneHigherWorse(pct(iss.churn_high), 12, 25) },
    { label: "Critical care",   count: iss.critical_care,    tone: "neutral" as KpiTone },
    { label: "LIHEAP-eligible", count: iss.liheap,           tone: "neutral" as KpiTone },
    { label: "≥2 complaints",   count: iss.complaints_2plus, tone: toneHigherWorse(pct(iss.complaints_2plus), 10, 25) },
    { label: "Heavy outages",   count: iss.heavy_outages,    tone: toneHigherWorse(pct(iss.heavy_outages), 10, 25) },
  ] : [];

  const d = data.distributions;
  const loadKwh = data.load.groupKwh;
  const terrKwh = data.load.territoryKwh;
  const peerP75 = data.load.groupPeerP75;
  const loadChip = loadKwh != null && terrKwh != null
    ? `${loadKwh >= terrKwh ? "+" : "−"}${fmtNum(Math.abs(loadKwh - terrKwh))} kWh vs territory` : "";
  const peerPct = loadKwh != null && peerP75 != null && peerP75 > 0 ? Math.round((loadKwh / peerP75) * 100) : null;
  const peerTone = peerPct == null ? "neutral" : peerPct > 110 ? "bad" : peerPct < 90 ? "good" : "neutral";
  const sample = data.sample ?? [];

  return (
    <aside className={`cell-drill${loading ? " is-refreshing" : ""}`} data-tour="focus-rail">
      <div className="cell-drill-header">
        <div>
          <div className="cell-drill-eyebrow">
            {eyebrow}
            {loading && <span className="rail-updating"><span className="rail-spinner" />Updating…</span>}
          </div>
          <h3>{formatUnitCount(fmtNum(primaryCount), primaryCount, grainUnit)}</h3>
          <div className="subtle">
            {fmtNum(data.residential ?? 0)} residential · {fmtNum(data.commercial ?? 0)} commercial
            {data.truncated ? " · sampled" : ""}
            {/* Show premise count as secondary when grain isn't premise and they diverge. */}
            {grain !== "premise" && secondaryCount !== primaryCount && (
              <> · {formatUnitCount(fmtNum(secondaryCount), secondaryCount, secondaryUnit)}</>
            )}
          </div>
        </div>
      </div>
      {/* Grain hint: Customer grain lights every premise for the cohort's customers,
          including locations outside any area you drew or clicked. */}
      {showGrainHint && (
        <div className="grain-hint">
          {distinctCustomers === 1
            ? <>Showing all {fmtNum(total)} premises for this customer.{" "}</>
            : <>Customer grain: showing all {fmtNum(total)} premises for these {fmtNum(distinctCustomers)} customers — including locations outside the area you selected.{" "}</>
          }
          Switch to <strong>Premise</strong> grain above to focus only on the selected area.
        </div>
      )}

      {vitals.length > 0 && (
        <div className="group-vitals">
          {vitals.map((it) => (
            <div key={it.label} className="gv">
              <div className="gv-label">{it.label}</div>
              <div className={`gv-val tone-${it.tone}`}>{it.value}</div>
            </div>
          ))}
        </div>
      )}

      {issueRows.length > 0 && (
        <Section title="Issue mix">
          <div className="delta-grid">
            {issueRows.map((s) => (
              <div key={s.label} className="delta-row">
                <div className="delta-label">{s.label}</div>
                <div className="delta-value">{pct(s.count)}%</div>
                <div className={`delta-comp tone-${s.tone}`}>{fmtNum(s.count)} of {fmtNum(n)}</div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {(data.themes ?? []).length > 0 && (
        <Section title="Top complaint themes" subtitle="90d">
          <ul className="theme-list">
            {(data.themes ?? []).map((t) => (
              <li key={t.sub_category}>
                <span className="theme-name">{t.sub_category.replace(/_/g, " ")}</span>
                <span className="theme-count">{fmtNum(t.n)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Segment mix">
        <ServerDist label="Customer class"       buckets={d.customer_class}  total={n} />
        <ServerDist label="Usage vs peers"        buckets={d.usage_band}      total={n} />
        <ServerDist label="Engagement"            buckets={d.engagement_tier} total={n} />
        <ServerDist label="Dissatisfaction risk"  buckets={d.churn_risk_band} total={n} />
      </Section>

      {program && <ProgramSection programId={program.programId} derLabel={program.derLabel} customers={EMPTY_ROWS} onSelectCustomer={onSelectCustomer} />}

      <Section title="Demographics">
        <ServerDist label="Income band"             buckets={d.income_band}         total={n} />
        <ServerDist label="Age (head of household)" buckets={d.age_band_hoh}         total={n} />
        <ServerDist label="Household size"          buckets={d.household_size}       total={n} />
        <ServerDist label="Account tenure"          buckets={d.account_tenure_band}  total={n} />
      </Section>

      <Section title="Property & load">
        <ServerDist label="Building type"    buckets={d.building_subtype} total={n} />
        <ServerDist label="Heating fuel"     buckets={d.heating_fuel}     total={n} />
        <ServerDist label="Envelope quality" buckets={d.envelope_quality} total={n} />
        <ServerDist label="Build vintage"    buckets={d.vintage}          total={n} />
        <div className="delta-grid" style={{ marginTop: 10 }}>
          <div className="delta-row">
            <div className="delta-label">Avg monthly use</div>
            <div className="delta-value">{fmtKwh(loadKwh)}</div>
            {loadChip && <div className="delta-comp tone-neutral">{loadChip}</div>}
          </div>
          <div className="delta-row">
            <div className="delta-label">Usage vs peer p75</div>
            <div className="delta-value">{peerPct != null ? `${peerPct}%` : "—"}</div>
            <div className={`delta-comp tone-${peerTone}`}>
              {peerPct == null ? "—" : peerPct > 110 ? "above peers" : peerPct < 90 ? "below peers" : "in line with peers"}
            </div>
          </div>
        </div>
      </Section>

      <Section
        title={grain === "premise" ? "Premises" : "Customers"}
        subtitle={total > sample.length ? `top ${fmtNum(sample.length)} of ${fmtNum(total)}` : fmtNum(sample.length)}
      >
        <ul className="cell-customer-list">
          {sample.map((c) => (
            <li
              key={c.account_number}
              className="cell-customer-row"
              onClick={() => (grain === "premise" ? onSelectPremise(c.premise_number) : onSelectCustomer(c.account_number))}
              title={grain === "premise" ? "Drill into this premise" : "Drill into this customer"}
            >
              <div className="name">Account {shortId(c.account_number)}</div>
              <div className="meta">{c.customer_class} · {c.engagement_tier} eng · {c.usage_band} use</div>
              <div className="badges">
                {c.payment_stressed_flag && <span className="badge alert">Payment stress</span>}
                {c.churn_risk_band === "high" && <span className="badge alert">Dissatisfied</span>}
                {c.critical_care_flag && <span className="badge info">Critical care</span>}
                {(() => {
                  const k = numOrZero(grain === "premise" ? c.premise_complaint_count_90d : c.recent_complaint_count_90d);
                  return k >= 2 ? <span className="badge warn">{k} complaints</span> : null;
                })()}
                {numOrZero(c.recent_outage_minutes_90d) > 240 && <span className="badge warn">Outages</span>}
              </div>
            </li>
          ))}
        </ul>
      </Section>
    </aside>
  );
}
