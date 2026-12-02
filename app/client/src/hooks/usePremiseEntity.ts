import { panelOf, useEntity, type EntityFailure, type PanelResult } from "./useEntity";
import type { PendingSource } from "./pendingMessage";

// Drawers from Lakebase (GET /api/entity/*): header + every panel in one
// request. The smart-meter load profiles stay on the warehouse.

export const PREMISE_SOURCE: PendingSource = "lakebase";

export interface PremiseHeaderResult<T> {
  // An array like the analytics hook's data, so callers keep using rows().
  data: T[] | null;
  loading: boolean;
  error: string | null;
  failure: EntityFailure | null;
  source?: string;
  retry: () => void;
}

export interface PremiseEntity<H, P extends Record<string, unknown>> {
  header: PremiseHeaderResult<H>;
  panel<K extends keyof P & string>(name: K): PanelResult<P[K]>;
}

// A drawer route's answer as a header + panels (premise, customer, accounts).
export function useDrawerEntity<H, P extends Record<string, unknown>>(url: string | null): PremiseEntity<H, P> {
  const e = useEntity(url);
  const data = e.loading ? null
    : e.body && e.body !== "not_found" ? [e.body.header as H]
    : [];
  return {
    header: { data, loading: e.loading, error: e.error, failure: e.failure, source: e.source, retry: e.retry },
    panel: (name) => panelOf(e, name),
  };
}

export function usePremiseEntity<H, P extends Record<string, unknown>>(premiseNumber: string): PremiseEntity<H, P> {
  return useDrawerEntity<H, P>(premiseNumber ? `/api/entity/premise/${encodeURIComponent(premiseNumber)}` : null);
}

// The customer drawer (GET /api/entity/customer/:account_number): header +
// every main-view panel; and its Accounts & Premises tab, loaded when opened.
export function useCustomerEntity<H, P extends Record<string, unknown>>(accountNumber: string): PremiseEntity<H, P> {
  return useDrawerEntity<H, P>(accountNumber ? `/api/entity/customer/${encodeURIComponent(accountNumber)}` : null);
}

export function useCustomerAccounts<P extends Record<string, unknown>>(accountNumber: string): PremiseEntity<{ account_number: string }, P> {
  return useDrawerEntity<{ account_number: string }, P>(
    accountNumber ? `/api/entity/customer/${encodeURIComponent(accountNumber)}/accounts` : null);
}

// The owner drawer (GET /api/entity/owner/:owner_number): header + portfolio roster.
export function useOwnerEntity<H, P extends Record<string, unknown>>(ownerNumber: string): PremiseEntity<H, P> {
  return useDrawerEntity<H, P>(ownerNumber ? `/api/entity/owner/${encodeURIComponent(ownerNumber)}` : null);
}

export function useServicePointMeters<T>(servicePointNumber: string): PanelResult<T> {
  const e = useEntity(servicePointNumber ? `/api/entity/service-point/${encodeURIComponent(servicePointNumber)}/meters` : null);
  return panelOf<T>(e, "meters");
}
