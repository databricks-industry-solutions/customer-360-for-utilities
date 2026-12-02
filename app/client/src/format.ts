// Display formatters shared by the drawers, the rail, the map and the CSAT
// view. Every formatter prints "—" for a missing value, so a blank query
// column never throws or shows "NaN".

// Databricks SQL returns DECIMAL/numeric columns as strings over JSON. num()
// coerces them to a number, or null when absent or not finite.
export function num(n: number | string | null | undefined): number | null {
  if (n == null || n === "") return null;
  const v = typeof n === "string" ? Number(n) : n;
  return Number.isFinite(v) ? v : null;
}

// num() for callers that need a number to compare or sum: 0 when absent.
export function numOrZero(n: number | string | null | undefined): number {
  if (n == null) return 0;
  const v = typeof n === "string" ? Number(n) : n;
  return Number.isFinite(v) ? v : 0;
}

// BOOLEAN columns arrive as the literal strings "true"/"false" over JSON, and
// "false" is truthy in JS, so a bare `if (row.some_flag)` is always true. Route
// every BOOLEAN column through this before a truthy check.
export function bool(b: boolean | string | null | undefined): boolean {
  return b === true || b === "true";
}

export function fmtNum(n: number | string | null | undefined, frac = 0): string {
  const v = num(n);
  if (v == null) return "—";
  return v.toLocaleString(undefined, { maximumFractionDigits: frac });
}

export function fmtKwh(n: number | string | null | undefined): string {
  const v = num(n);
  return v == null ? "—" : `${Math.round(v).toLocaleString()} kWh`;
}

export function fmtUSD(n: number | string | null | undefined): string {
  const v = num(n);
  return v == null ? "—" : `$${v.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

export function fmtDate(s: string | null | undefined): string {
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// Compact duration for outage ETAs / time-out, e.g. "2h 15m" or "45m".
export function fmtDuration(mins: number | string | null | undefined): string {
  const m = Math.round(numOrZero(mins));
  if (m <= 0) return "—";
  const h = Math.floor(m / 60), r = m % 60;
  return h > 0 ? `${h}h ${r}m` : `${r}m`;
}
