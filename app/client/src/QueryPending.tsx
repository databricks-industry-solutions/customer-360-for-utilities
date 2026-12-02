import { useEffect, useRef, useState } from "react";
import { Skeleton, useResourceStatus } from "@databricks/appkit-ui/react";
import { pendingMessage, type PendingSource } from "./hooks/pendingMessage";

// The pending state of one panel: a skeleton, plus a line saying what it is
// waiting on once that's worth knowing (hooks/pendingMessage.ts). Every
// panel uses this instead of its own "Loading…" text, so a slow or cold
// warehouse reads the same everywhere. The ResourceStatusIndicator toast
// (main.tsx) still gives the one global "warming up" notice.
export function QueryPending({
  source = "warehouse",
  lines = 2,
}: {
  source?: PendingSource;
  lines?: number;
}) {
  const startedAt = useRef(Date.now());
  const [now, setNow] = useState(startedAt.current);
  // Only warehouse panels ever show a timed line; Lakebase panels don't tick.
  useEffect(() => {
    if (source !== "warehouse") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [source]);
  const warehouse = useResourceStatus({ kind: "warehouse" }).worst;
  // A cold start is timed from when the warehouse was first seen not RUNNING,
  // so every panel (and the toast) shows the same time; a slow query from
  // this panel's own start.
  const elapsed = now - (warehouse ? warehouse.startedAt : startedAt.current);
  const msg = pendingMessage(source, elapsed, warehouse?.state);
  // Screen readers get the state once, not the ticking seconds.
  const spoken = !msg ? "Loading" : msg.replace(/….*$/, "…");
  return (
    <div className="query-pending" aria-busy="true" data-source={source}>
      <span className="visually-hidden" role="status">{spoken}</span>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className="query-pending-bar" style={{ width: `${90 - i * 25}%` }} />
      ))}
      {msg && <div className="query-pending-msg" aria-hidden="true">{msg}</div>}
    </div>
  );
}
