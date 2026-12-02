import { useEffect, useState } from "react";
import { panelOf, useEntity, type EntityFailure } from "./useEntity";

// The top-bar search from Lakebase (GET /api/search?q=). The term is debounced so typing doesn't send a request per key;
// answers are cached per term like the drawers (useEntity).

export const SEARCH_MIN = 2;
export const SEARCH_DEBOUNCE_MS = 150;

export interface SearchResult<T> {
  rows: T[];
  // True from the keystroke until the answer for the current term arrives.
  loading: boolean;
  error: string | null;
  failure: EntityFailure | null;
}

export function useSearch<T>(term: string): SearchResult<T> {
  const trimmed = term.trim();
  const [debounced, setDebounced] = useState(trimmed);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [trimmed]);
  const active = debounced.length >= SEARCH_MIN ? debounced : null;
  const e = useEntity(active ? `/api/search?q=${encodeURIComponent(active)}` : null);
  const p = panelOf<T>(e, "results");
  return {
    rows: p.data ?? [],
    loading: trimmed !== debounced || p.loading,
    error: p.error,
    failure: e.failure,
  };
}
