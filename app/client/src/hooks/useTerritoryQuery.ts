import { useEffect, useRef, type DependencyList } from "react";
import type { ProgramRef } from "../map/aggregate";
import type { QueryKind, WireQuery } from "../map/territoryService";
import type { TerritoryClient } from "../map/useTerritory";
import { perfMark } from "./useViewportFetch";

// useViewportFetch's counterpart on the browser territory: on each
// deps change, ask the territory worker. The worker answers the latest request
// per channel and drops older ones as superseded, as useViewportFetch aborts
// a stale fetch. `request` and `onData` are read at dispatch, as there.
export function useTerritoryQuery<T>(config: {
  client: TerritoryClient | null;
  active: boolean;
  channel: string;
  kind: QueryKind;
  request: () => { query: WireQuery; program?: ProgramRef };
  onData: (result: T, version: string) => void;
  setLoading?: (loading: boolean) => void;
  setError?: (error: string | null) => void;
  deps: DependencyList;
}) {
  const seq = useRef(0);
  useEffect(() => {
    const c = config.client;
    if (!config.active || !c) return;
    const mine = ++seq.current;
    config.setLoading?.(true);
    const { query, program } = config.request();
    perfMark(`c360:territory:${config.channel}:request`);
    c.query<T>(config.channel, config.kind, query, { program })
      .then((o) => {
        if (mine !== seq.current || o.superseded) return;
        config.onData(o.result, o.version);
        config.setError?.(null);
        perfMark(`c360:territory:${config.channel}:data`);
      })
      .catch((e) => {
        if (mine !== seq.current) return;
        const msg = `[territory:${config.channel}] ${e instanceof Error ? e.message : String(e)}`;
        console.error(msg);
        config.setError?.(msg);
      })
      .finally(() => { if (mine === seq.current) config.setLoading?.(false); });
    return () => {
      // A newer dispatch (or deactivation) owns the loading flag now.
      if (mine === seq.current) { seq.current++; config.setLoading?.(false); }
    };
  }, [config.client, config.active, ...config.deps]); // eslint-disable-line react-hooks/exhaustive-deps
}
