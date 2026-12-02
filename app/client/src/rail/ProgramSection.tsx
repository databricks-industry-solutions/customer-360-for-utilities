import { useMemo } from "react";
import { sql } from "@databricks/appkit-ui/js";
import { LineChart, Line, ResponsiveContainer } from "recharts";
import { rows, useC360Query } from "../queryUtils";
import { fmtNum, fmtKwh, numOrZero, bool } from "../format";
import type { PointRow } from "../mapTypes";
import { Section } from "./RailSection";
import { QueryPending } from "../QueryPending";
import { localityText } from "../filters";

// ────────────────────────────────────────────────────────────────────
// Program section — shown in the group panel when a program lens is active.
// Group-scoped adoption comes from the dots' is_enrolled/has_der flags; the
// program-wide funnel, enrollment trend, and recommended targets come from the
// mkt_* queries. This folds in the former standalone Marketing view.
// ────────────────────────────────────────────────────────────────────

export interface ProgramKpisRow {
  program_name: string;
  n_enrolled_total: number; n_eligible: number; pct_adoption: number;
  n_eligible_not_enrolled: number; total_kwh_saved: number; total_rebate_paid: number;
}
export interface CampaignTargetRow {
  account_number: string; service_address: string; service_city: string; county: string;
  customer_class: string; engagement_tier: string;
  high_user_flag: boolean; liheap_eligible: boolean; payment_stressed_flag: boolean;
  avg_monthly_kwh_12mo: number; fit_score: number;
}
export interface EnrollMonthlyRow { program_id: string; year_month: string; n_enrolled: number; }

export function ProgramSection({
  programId, derLabel, customers, onSelectCustomer,
}: {
  programId: string;
  derLabel: string | null;
  customers: PointRow[];
  onSelectCustomer: (id: string) => void;
}) {
  const params = useMemo(() => ({ program_id: sql.string(programId) }), [programId]);
  const kpisQ = useC360Query<ProgramKpisRow>("mkt_program_kpis", params);
  const targetsQ = useC360Query<CampaignTargetRow>("mkt_recommended_targets", params);
  const monthlyQ = useC360Query<EnrollMonthlyRow>("mkt_enrollment_monthly", {});
  const kpis = rows(kpisQ.data)[0];
  const targets = rows(targetsQ.data);

  // Group-scoped adoption from the dots already loaded (carry is_enrolled /
  // has_der only when a program lens is active). Null for groups without flags.
  const group = useMemo(() => {
    const withFlags = customers.filter((c) => c.is_enrolled !== undefined);
    if (withFlags.length === 0) return null;
    let enrolled = 0, detected = 0, gap = 0;
    for (const c of withFlags) {
      if (c.is_enrolled) enrolled++;
      if (c.has_der) detected++;
      if (c.has_der && !c.is_enrolled) gap++;
    }
    return { n: withFlags.length, enrolled, detected, gap };
  }, [customers]);

  const trend = useMemo(() => {
    return rows(monthlyQ.data).filter((r) => r.program_id === programId)
      .map((r) => ({ month: r.year_month, n: numOrZero(r.n_enrolled) }))
      .sort((a, b) => a.month.localeCompare(b.month));
  }, [monthlyQ.data, programId]);

  const det = derLabel || "target device";
  const pct = (x: number) => (group && group.n ? Math.round((x / group.n) * 100) : 0);

  return (
    <Section title="Program" subtitle={kpis?.program_name}>
      {group && (
        <>
          <div className="dist-group-label">In this group</div>
          <div className="delta-grid">
            <div className="delta-row">
              <div className="delta-label">Enrolled</div>
              <div className="delta-value">{pct(group.enrolled)}%</div>
              <div className="delta-comp tone-neutral">{fmtNum(group.enrolled)} of {fmtNum(group.n)}</div>
            </div>
            <div className="delta-row">
              <div className="delta-label">{det} detected</div>
              <div className="delta-value">{pct(group.detected)}%</div>
              <div className="delta-comp tone-neutral">{fmtNum(group.detected)} of {fmtNum(group.n)}</div>
            </div>
            <div className="delta-row">
              <div className="delta-label">{det}, not enrolled</div>
              <div className="delta-value">{fmtNum(group.gap)}</div>
              <div className="delta-comp tone-bad">retargeting opportunity</div>
            </div>
          </div>
        </>
      )}

      {kpis && (
        <>
          <div className="dist-group-label" style={{ marginTop: 10 }}>Program-wide</div>
          <div className="delta-grid">
            <div className="delta-row">
              <div className="delta-label">Adoption</div>
              <div className="delta-value">{fmtNum(kpis.pct_adoption, 1)}%</div>
              <div className="delta-comp tone-neutral">{fmtNum(kpis.n_enrolled_total)} of {fmtNum(kpis.n_eligible)} eligible</div>
            </div>
            <div className="delta-row">
              <div className="delta-label">Eligible, not enrolled</div>
              <div className="delta-value">{fmtNum(kpis.n_eligible_not_enrolled)}</div>
              <div className="delta-comp tone-neutral">addressable base</div>
            </div>
            <div className="delta-row">
              <div className="delta-label">Energy saved</div>
              <div className="delta-value">{fmtKwh(kpis.total_kwh_saved)}</div>
              <div className="delta-comp tone-good">to date</div>
            </div>
          </div>
        </>
      )}

      {trend.length > 1 && (
        <>
          <div className="dist-group-label" style={{ marginTop: 10 }}>Monthly enrollments</div>
          <div style={{ width: "100%", height: 56 }}>
            <ResponsiveContainer>
              <LineChart data={trend}>
                <Line type="monotone" dataKey="n" stroke="var(--accent)" strokeWidth={1.5} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </>
      )}

      <div className="dist-group-label" style={{ marginTop: 10 }}>Recommended targets</div>
      {targetsQ.loading ? (
        <QueryPending />
      ) : targets.length === 0 ? (
        <div className="subtle">No high-fit candidates not yet enrolled.</div>
      ) : (
        <ul className="cell-customer-list">
          {targets.slice(0, 10).map((t) => (
            <li
              key={t.account_number}
              className="cell-customer-row"
              onClick={() => onSelectCustomer(t.account_number)}
              title="Drill into this customer"
            >
              <div className="name">Fit {t.fit_score} · {t.service_address}</div>
              <div className="meta">
                {localityText({ city: t.service_city, county: t.county })} · {t.customer_class} · {fmtKwh(t.avg_monthly_kwh_12mo)}/mo
              </div>
              <div className="badges">
                {bool(t.high_user_flag) && <span className="badge warn">High usage</span>}
                {bool(t.payment_stressed_flag) && <span className="badge alert">Payment stress</span>}
                {bool(t.liheap_eligible) && <span className="badge info">LIHEAP</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
