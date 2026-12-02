import { useEffect, useMemo, useRef } from "react";
import { panelOf, useEntity, type EntityFailure, type EntityResult, type PanelResult } from "./useEntity";

// Reference data from Lakebase (GET /api/reference): the demo config's one
// row (the header) and the active DSM programs, one request shared by every
// caller (cached like the drawers, useEntity).

export const REFERENCE_URL = "/api/reference";
// The callers (Explorer, CsatView) stay mounted, so a failed load (a Lakebase
// cold start) is asked again rather than kept.
export const REFERENCE_RETRY_MS = 10_000;

// A reference read; `retrying` = it failed and will be asked again (a 5xx or
// no answer; a 4xx or a deploy without the route won't change on retry).
export type ReferenceResult<T> = PanelResult<T> & { retrying: boolean };
const retryable = (f: EntityFailure | null) => f != null;

function useReferenceEntity(): EntityResult {
  const e = useEntity(REFERENCE_URL);
  const { failure, retry } = e;
  useEffect(() => {
    if (!retryable(failure)) return;
    const t = setTimeout(retry, REFERENCE_RETRY_MS);
    return () => clearTimeout(t);
  }, [failure, retry]);
  // While a retry is in flight, keep showing the failure it is retrying
  // rather than flashing back to "loading" every REFERENCE_RETRY_MS.
  const lastFailed = useRef<EntityResult | null>(null);
  if (!e.loading) lastFailed.current = e.failure ? e : null;
  return e.loading && lastFailed.current ? lastFailed.current : e;
}

// The demo config as a one-row array, like the analytics hook's data.
export function useDemoConfig<C>(): ReferenceResult<C> {
  const e = useReferenceEntity();
  return useMemo(() => {
    if (e.loading) return { data: null, loading: true, error: null, retrying: false };
    const h = e.body && e.body !== "not_found" ? e.body.header : null;
    return { data: h ? [h as C] : [], loading: false, error: e.error, retrying: retryable(e.failure) };
  }, [e.loading, e.body, e.error, e.failure]);
}

export function usePrograms<P>(): ReferenceResult<P> {
  const e = useReferenceEntity();
  // panelOf reads only loading/body/error; `e` itself is a new object every render.
  return useMemo(() => ({ ...panelOf<P>(e, "programs"), retrying: retryable(e.failure) }), [e.loading, e.body, e.error, e.failure]);
}
