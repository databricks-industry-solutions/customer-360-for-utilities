import { useEffect, useState } from "react";
import { filterStrings, type FilterState } from "../filters";

// Group analytics for the focus cohort (or the whole territory by default).
// Lifted OUT of the rail so the SAME loaded result and the SAME loading flag
// drive both the right-rail FocusPanel AND the top context bar — so the headline
// count reveals on one frame in both places, instead of the bar (fed by the
// faster /api/focus/set) jumping a beat before the rail (fed by this query).
export function useGroupAnalytics(
  sessionId: string,
  focusActive: boolean,
  focusVersion: number,
  focusPending: boolean,
  filters: FilterState,
  // The complaint layer's theme ("" = all), so the rail's complaint count
  // matches the layer when a theme is selected.
  complaintTheme: string,
) {
  const [data, setData] = useState<GroupAnalytics | null>(null);
  // Which cohort version the displayed metrics belong to. The fetch only kicks
  // off once `focusVersion` bumps (after focus/set returns), so any version
  // newer than what we've loaded means a refresh is in flight.
  const [loadedVersion, setLoadedVersion] = useState(-1);
  // The version `data` belongs to: a failed fetch keeps the old data.
  const [dataVersion, setDataVersion] = useState(-1);
  useEffect(() => {
    // Don't refetch while a cohort commit is mid-flight (focusPending). The
    // optimistic focusActive flip fires this effect BEFORE /api/focus/set has
    // written the cohort into app_focus_set, so a cohort-body query would read
    // an EMPTY cohort and land total:0 — flashing the rail 995 → 0 → real.
    // focusPending clears right after the /set ack bumps focusVersion, so the
    // fetch that actually runs reads the committed cohort; meanwhile the rail
    // holds the prior numbers through the spinner (useGroupAnalytics keeps the
    // last `data`), then reveals the real count on one frame.
    if (focusPending) return;
    let cancelled = false;
    // With no cohort active, still carry any live attribute filters so the
    // rail agrees with the filtered-but-no-cohort map (Issue 1 desync) —
    // a cohort's analytics already reflect its own membership regardless of
    // filters, so filters only need forwarding on the territory-default path.
    fetch("/api/genie/group", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(focusActive ? { sessionId } : filterStrings(filters)), complaintTheme }),
    })
      .then((r) => r.json())
      .then((d) => { if (!cancelled && !d.error) { setData(d as GroupAnalytics); setDataVersion(focusVersion); } })
      .catch((e) => { if (!cancelled) console.error("[focus/analytics]", e); })
      .finally(() => { if (!cancelled) setLoadedVersion(focusVersion); });
    return () => { cancelled = true; };
  }, [sessionId, focusActive, focusVersion, focusPending, filters, complaintTheme]);
  // Loading spans BOTH phases of a cohort change: focus/set in flight
  // (focusPending), then this re-query (focusVersion ahead of what we've loaded).
  // Deriving it closes the one-frame gap at the hand-off where the spinner
  // would otherwise flicker out.
  const loading = focusPending || focusVersion !== loadedVersion;
  return { data, loading, current: !loading && dataVersion === focusVersion };
}

// Server-enriched group analytics from /api/genie/group — counts, issue mix,
// segment mix, demographics, property, and load for the focus group. Computed
// entirely server-side (by session cohort or territory), so it needs no loaded
// dots and works at any zoom.
export interface GroupDistBucket { bucket: string; n: number; }
export interface GroupSampleRow {
  account_number: string;
  premise_number: string;
  customer_class: string;
  engagement_tier: string;
  usage_band: string;
  payment_stressed_flag: boolean;
  churn_risk_band: string;
  critical_care_flag: boolean;
  recent_complaint_count_90d: number;
  premise_complaint_count_90d: number;
  recent_outage_minutes_90d: number;
  // The owning party of this row's premise, if any (bridge_premise_owner).
  owner_number: string | null;
  owner_display_name: string | null;
}
export interface GroupAnalytics {
  n: number;
  total?: number;
  // Same cohort at customer grain — `total` is service
  // locations (the default unit); this collapses multi-site customers to one.
  distinctCustomers?: number;
  // Same cohort at owner grain — a chain or landlord's premises
  // collapse to one owner.
  distinctOwners?: number;
  residential?: number;
  commercial?: number;
  truncated: boolean;
  issues?: {
    payment_stressed: number; churn_high: number; critical_care: number;
    liheap: number; complaints_2plus: number; heavy_outages: number;
    // Customer grain / premise grain (pinned to a cohort premise); see the server.
    total_complaints_90d: number; total_complaints_90d_premise: number;
    complaints_90d_unmapped: number;
    avg_digital_adoption: number; avg_outage_min: number;
  };
  load: { groupKwh: number | null; territoryKwh: number | null; groupPeerP75: number | null };
  distributions: Record<string, GroupDistBucket[]>;
  themes?: { sub_category: string; n: number }[];
  sample?: GroupSampleRow[];
}
