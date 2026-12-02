// What a panel says while its query is still running. Kept free of React/AppKit imports so unit tests load it
// under Node.
//
// A fast query shows only the skeleton. Past SLOW_AFTER_MS a warehouse panel
// says it is waiting on the warehouse, with the time so far. When the
// warehouse is known not to be RUNNING (AppKit's analytics stream, or the
// map's /api/config/warehouse poll, published it), the panel says so straight
// away, slow or not. Lakebase panels show the skeleton only: their route
// answers or fails within its own deadline.

export const SLOW_AFTER_MS = 1000;

export type PendingSource = "warehouse" | "lakebase";

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} m ${String(s % 60).padStart(2, "0")} s`;
}

export function pendingMessage(
  source: PendingSource,
  elapsedMs: number,
  warehouseState: string | null | undefined,
): string | null {
  if (source !== "warehouse") return null;
  const t = formatElapsed(elapsedMs);
  if (warehouseState === "DELETED" || warehouseState === "DELETING") return "SQL warehouse unavailable";
  if (warehouseState && warehouseState !== "RUNNING") return `SQL warehouse starting… ${t}`;
  if (elapsedMs < SLOW_AFTER_MS) return null;
  return `Running on SQL warehouse… ${t}`;
}
