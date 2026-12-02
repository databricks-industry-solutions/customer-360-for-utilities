import { useEffect, useId, useRef } from "react";
import { useResourceStatusPublisher } from "@databricks/appkit-ui/react";
import { severityForWarehouseState } from "./warehouseSeverity";

// Warehouse cold-start status for the warehouse-direct routes (/api/genie/*).
//
// AppKit's analytics queries stream the warehouse state and publish it into the
// ResourceStatusProvider themselves. The warehouse-direct routes return plain
// JSON, so while one of them has been in flight longer than SLOW_MS this polls
// GET /api/config/warehouse and publishes the same `warehouse` status, so the
// one ResourceStatusIndicator toast covers both paths. Nothing is polled for
// fast requests, and the status is withdrawn as soon as `inFlight` goes false.

const SLOW_MS = 1500;
const POLL_MS = 2000;
// A refetch within this long of the last one ending counts as the same cold
// start (a pan mid-start); after a longer gap the next request starts fresh.
const SAME_START_MS = 5000;

export function useWarehouseStatusWhile(inFlight: boolean, label: string): void {
  const { publish, unpublish } = useResourceStatusPublisher(useId(), label, { kindHint: "warehouse" });
  // When this cold start began, kept across a quick refetch (a pan during a
  // cold start toggles inFlight) so the toast's elapsed time doesn't reset;
  // cleared once the warehouse is seen RUNNING or after an idle gap.
  const startedAtRef = useRef<number | null>(null);
  const idleSinceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!inFlight) {
      unpublish();
      idleSinceRef.current = Date.now();
      return;
    }
    if (idleSinceRef.current !== null && Date.now() - idleSinceRef.current > SAME_START_MS) startedAtRef.current = null;
    idleSinceRef.current = null;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const r = await fetch("/api/config/warehouse", { headers: { Accept: "application/json" } });
        const state = r.ok ? String(((await r.json()) as { state?: unknown }).state ?? "") : "";
        if (cancelled) return;
        const severity = state ? severityForWarehouseState(state) : null;
        if (severity) {
          startedAtRef.current ??= Date.now();
          publish({ kind: "warehouse", state, severity, startedAt: startedAtRef.current });
        } else if (state) {
          startedAtRef.current = null;
          publish(null);
        }
      } catch {
        // Status is best-effort; the request itself still reports its own error.
      }
      if (!cancelled) timer = setTimeout(poll, POLL_MS);
    };
    // Already known cold (a refetch mid-start): check again right away.
    timer = setTimeout(poll, startedAtRef.current === null ? SLOW_MS : 0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unpublish();
    };
  }, [inFlight, publish, unpublish]);
}
