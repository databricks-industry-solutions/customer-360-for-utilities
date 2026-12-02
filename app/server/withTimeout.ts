// Rejects after `ms` if `p` hasn't settled. The underlying work is not
// cancelled (Postgres statement_timeout bounds it); callers answer 503.
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timeout after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}
