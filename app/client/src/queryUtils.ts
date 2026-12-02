import { useAnalyticsQuery } from "@databricks/appkit-ui/react";

// Normalize useAnalyticsQuery result to an array.
//
// AppKit's useAnalyticsQuery<T> returns { data: T | null }. Without the
// auto-generated appKitTypes.d.ts (which is produced at dev/build time and
// is not committed), TypeScript infers data as T | null rather than T[] | null.
// At runtime the value is always T[] or null; this helper bridges the gap so
// every callsite gets a T[] without unsafe casts, and tsc stays green without
// the generated registry.
// Typed arrays (the Lakebase entity hooks) pass straight through.
export function rows<T>(data: T[] | null | undefined): T[];
export function rows<T>(data: T | null | undefined): T[];
export function rows<T>(data: T | T[] | null | undefined): T[] {
  if (data == null) return [];
  return Array.isArray(data) ? data as T[] : [data];
}

// The app's analytics query hook — a thin wrapper over AppKit's
// useAnalyticsQuery. Every call site imports useC360Query, never
// useAnalyticsQuery directly, so read-path behaviour stays in one place.
//
// Read identity is decided on the server, not here: AppKit (>= 0.90) runs a
// query as the viewer when its file is named `<key>.obo.sql` and as the app SP
// for `<key>.sql`, behind the same POST /api/analytics/query/:key route. In obo
// mode the app's boot command (app.yaml) renames every query file to
// `.obo.sql`, so one build serves both modes.
export function useC360Query<T = unknown>(
  queryKey: Parameters<typeof useAnalyticsQuery>[0],
  parameters?: Parameters<typeof useAnalyticsQuery<T>>[1],
  options?: Parameters<typeof useAnalyticsQuery<T>>[2],
): ReturnType<typeof useAnalyticsQuery<T>> {
  return useAnalyticsQuery<T>(queryKey, parameters, options);
}
