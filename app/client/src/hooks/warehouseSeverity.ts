// Warehouse state -> resource-status severity, matching AppKit's analytics
// publisher (RUNNING publishes nothing). Kept free of React/AppKit imports so
// unit tests can load it under Node.
export function severityForWarehouseState(state: string): "pending" | "error" | null {
  if (state === "RUNNING") return null;
  if (state === "DELETED" || state === "DELETING") return "error";
  return "pending";
}
