// Client side of app state (/api/me, server/appState.ts): preferences, recently
// opened profiles, pins and saved focus groups, kept in one small module store
// shared by the top-bar search, the drawer pin button, the focus panel and the
// theme / nav-collapse settings.
//
// In the browser, saved state is an extra: when /api/me is unavailable (a
// 503, local dev without the proxy), every call fails quietly and the UI
// shows no recents or pins. (Server side, a Lakebase plugin setup failure at
// boot still stops the app.) localStorage stays the instant first-paint cache
// for preferences.
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { InspectorSubject } from "./PremiseInspector";
import type { MapLayerId } from "./map/mapLayers";

export type EntityType = "premise" | "customer" | "owner";
export interface SavedEntity { entity_type: EntityType; entity_key: string; label: string | null }
export interface Preferences { theme?: "dark" | "light"; navCollapsed?: boolean; mapLayer?: MapLayerId }

// A saved focus group: the definition that rebuilds the cohort on load (the
// server's focusDefinition), and its counts when saved.
export type FocusFilterStrings = { customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string };
export type FocusGroupGrain = "premise" | "customer" | "owner" | null;
export type FocusGroupDefinition =
  // sqlSig: the server's signature, without which /focus/set won't run it.
  | { kind: "sql"; sql: string; sqlSig?: string }
  | { kind: "filters"; filters: FocusFilterStrings }
  | { kind: "hexes"; resolution: number; cells: string[]; grain?: FocusGroupGrain }
  | { kind: "shape"; polygon: [number, number][]; grain?: FocusGroupGrain; filters?: FocusFilterStrings; complaintTheme?: string };
// Key figures as of saving (the server's focusStats). Issue counts are out of
// sampleSize, the analytics' row count.
export interface FocusGroupStats {
  residential?: number | null; commercial?: number | null; owners?: number | null;
  paymentStressed?: number | null; dissatisfied?: number | null; criticalCare?: number | null;
  complaints2plus?: number | null; heavyOutages?: number | null; sampleSize?: number | null; complaints90d?: number | null;
  avgOutageMin?: number | null; digitalAdoption?: number | null; avgMonthlyKwh?: number | null; territoryMonthlyKwh?: number | null;
  topThemes?: { theme: string; n: number }[];
}
export { FOCUS_NOTES_MAX } from "./focusLimits";
export interface SavedFocusGroup {
  group_id: string;
  name: string;
  definition: FocusGroupDefinition;
  locations: number | null;
  customers: number | null;
  notes?: string | null;
  stats?: FocusGroupStats | null;
  created_at: string;
  updated_at: string;
}

interface State { available: boolean; recents: SavedEntity[]; pins: SavedEntity[]; prefs: Preferences | null; focusGroups: SavedFocusGroup[] }
let state: State = { available: false, recents: [], pins: [], prefs: null, focusGroups: [] };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// JSON or null: a non-JSON reply (the SPA's HTML when the route isn't
// registered) counts as unavailable, like any non-2xx.
async function api<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const r = await fetch(`/api/me${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    if (!r.ok) return null;
    if (r.status === 204) return {} as T;
    if (!(r.headers.get("content-type") ?? "").includes("application/json")) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

export function subjectKey(s: InspectorSubject): { entity_type: EntityType; entity_key: string } {
  return s.kind === "premise" ? { entity_type: "premise", entity_key: s.premiseNumber }
    : s.kind === "owner" ? { entity_type: "owner", entity_key: s.ownerNumber }
    : { entity_type: "customer", entity_key: s.accountNumber };
}
export function subjectOf(e: SavedEntity): InspectorSubject {
  return e.entity_type === "premise" ? { kind: "premise", premiseNumber: e.entity_key }
    : e.entity_type === "owner" ? { kind: "owner", ownerNumber: e.entity_key }
    : { kind: "customer", accountNumber: e.entity_key };
}
const same = (a: { entity_type: string; entity_key: string }, b: { entity_type: string; entity_key: string }) =>
  a.entity_type === b.entity_type && a.entity_key === b.entity_key;

// Display labels follow the server's rule (trimmed, ≤ 200 chars, blank → none).
const cleanLabel = (l: string | null | undefined) => (l ?? "").trim().slice(0, 200) || null;

let loaded: Promise<void> | null = null;
let attempts = 0;
const MAX_ATTEMPTS = 4;
// Called at app start (idempotent while a load is pending or done). A failed
// load (503 during a wake or the boot migration) is retried a few times with
// backoff, and the next caller after that tries again.
export function loadAppState(): Promise<void> {
  loaded ??= (async () => {
    const st = await api<{ prefs: Preferences; recents: SavedEntity[]; pins: SavedEntity[]; focusGroups?: SavedFocusGroup[] }>("/state");
    if (!st) {
      loaded = null;
      if (++attempts < MAX_ATTEMPTS) setTimeout(() => void loadAppState(), 2_000 * attempts);
      return;
    }
    attempts = 0;
    set({ available: true, prefs: st.prefs ?? {}, recents: st.recents, pins: st.pins, focusGroups: st.focusGroups ?? [] });
  })();
  return loaded;
}

export function useAppState(): State {
  return useSyncExternalStore(subscribe, () => state);
}

// Records an opened profile once its label (address / name) is known.
export async function recordRecent(s: InspectorSubject, label: string | null | undefined): Promise<void> {
  await loadAppState();
  if (!state.available) return;
  const k = subjectKey(s);
  const entry: SavedEntity = { ...k, label: cleanLabel(label) };
  set({ recents: [entry, ...state.recents.filter((e) => !same(e, k))].slice(0, 50) });
  await api("/recents", { method: "POST", body: JSON.stringify(entry) });
}

export function labelFor(s: InspectorSubject): string | null {
  const k = subjectKey(s);
  return state.recents.find((e) => same(e, k))?.label ?? state.pins.find((e) => same(e, k))?.label ?? null;
}

export async function setPinned(s: InspectorSubject, pinned: boolean): Promise<void> {
  if (!state.available) return;
  const k = subjectKey(s);
  const entry: SavedEntity = { ...k, label: cleanLabel(labelFor(s)) };
  const without = () => state.pins.filter((e) => !same(e, k));
  set({ pins: pinned ? [entry, ...without()] : without() });
  const ok = pinned
    ? await api("/pins", { method: "PUT", body: JSON.stringify(entry) })
    : await api(`/pins/${encodeURIComponent(k.entity_type)}/${encodeURIComponent(k.entity_key)}`, { method: "DELETE" });
  // Undo only this entry, so other pin changes made meanwhile survive.
  if (!ok) set({ pins: pinned ? without() : [entry, ...without()] });
}

export function isPinned(pins: SavedEntity[], s: InspectorSubject): boolean {
  const k = subjectKey(s);
  return pins.some((e) => same(e, k));
}

// Focus-group writes report the server's message on failure (a duplicate
// name, the cap), or a generic one when saved state is unreachable.
type GroupWrite = { ok: true; groupId?: string } | { ok: false; error: string };
async function groupCall(path: string, init: RequestInit): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const r = await fetch(`/api/me${path}`, { ...init, headers: { "content-type": "application/json" } });
    const body = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, body };
    // 4xx: this request can't succeed as sent (a taken name, the cap, a group
    // too large to save); 5xx or no answer: the store is down.
    if (r.status === 413) return { ok: false, error: "This focus group is too large to save." };
    if (r.status >= 400 && r.status < 500) return { ok: false, error: typeof body.error === "string" && r.status !== 400 ? body.error : "This focus group can't be saved." };
    return { ok: false, error: "Saved focus groups are unavailable right now." };
  } catch {
    return { ok: false, error: "Saved focus groups are unavailable right now." };
  }
}

export async function saveFocusGroup(
  name: string, definition: FocusGroupDefinition,
  counts: { locations: number | null; customers: number | null; stats?: FocusGroupStats | null },
): Promise<GroupWrite> {
  if (!state.available) return { ok: false, error: "Saved focus groups are unavailable right now." };
  const out = await groupCall("/focus-groups", { method: "POST", body: JSON.stringify({ name: name.trim(), definition, ...counts }) });
  if (!out.ok) return out;
  const group = out.body.group as SavedFocusGroup | undefined;
  if (!group?.group_id) return { ok: false, error: "Saved focus groups are unavailable right now." };
  set({ focusGroups: [group, ...state.focusGroups.filter((g) => g.group_id !== group.group_id)] });
  return { ok: true, groupId: group.group_id };
}

export async function renameFocusGroup(id: string, name: string): Promise<GroupWrite> {
  const out = await groupCall(`/focus-groups/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
  if (!out.ok) return out;
  // To the top, as the server lists them (newest change first).
  const g = state.focusGroups.find((x) => x.group_id === id);
  if (g) set({ focusGroups: [{ ...g, name: name.trim(), updated_at: new Date().toISOString() }, ...state.focusGroups.filter((x) => x.group_id !== id)] });
  return { ok: true };
}

// The write-up; empty clears it. Stays in place in the list.
export async function setFocusGroupNotes(id: string, notes: string): Promise<GroupWrite> {
  const out = await groupCall(`/focus-groups/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ notes }) });
  if (!out.ok) return out;
  const clean = notes.trim() || null;
  set({ focusGroups: state.focusGroups.map((g) => (g.group_id === id ? { ...g, notes: clean } : g)) });
  return { ok: true };
}

// Removed once the server confirms, so a failed delete leaves the row (and
// its error) where it was.
export async function deleteFocusGroup(id: string): Promise<GroupWrite> {
  const out = await groupCall(`/focus-groups/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!out.ok) return out;
  set({ focusGroups: state.focusGroups.filter((g) => g.group_id !== id) });
  return { ok: true };
}

// `base`, or "base 2", "base 3"… when the user already has a group by that name.
export function unusedGroupName(base: string, groups: SavedFocusGroup[]): string {
  const b = base.trim().slice(0, 74) || "Focus group";
  const taken = new Set(groups.map((g) => g.name.toLowerCase()));
  if (!taken.has(b.toLowerCase())) return b;
  for (let k = 2; ; k++) if (!taken.has(`${b} ${k}`.toLowerCase())) return `${b} ${k}`;
}

// Two-way sync of one preference with the server. When the server value
// arrives it wins over localStorage (so it follows the user to a new
// browser); if the server has none yet, the local value is saved. Later local
// changes are written back.
export function useSyncedPreference<K extends keyof Preferences>(
  key: K, value: Preferences[K], apply: (v: NonNullable<Preferences[K]>) => void,
): void {
  const { prefs } = useAppState();
  const arrived = prefs !== null;
  // The server value just applied, until `value` catches up with it. A
  // component that mounts after the document arrived runs both effects in
  // one commit; without this the second would write the stale local value
  // back over the server's.
  const applying = useRef<Preferences[K] | undefined>(undefined);
  useEffect(() => {
    if (!arrived) return;
    const server = state.prefs?.[key];
    if (server !== undefined && server !== null) {
      if (server !== value) applying.current = server;
      apply(server as NonNullable<Preferences[K]>);
    } else save(key, value);
    // Once, when the server document arrives; `apply` is a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrived]);
  useEffect(() => {
    if (applying.current !== undefined) {
      if (value !== applying.current) return;
      applying.current = undefined;
    }
    if (state.prefs === null || state.prefs[key] === undefined || state.prefs[key] === value) return;
    save(key, value);
  }, [key, value]);
}

let prefWrites = Promise.resolve();
function save<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
  if (!state.available || state.prefs === null || value === undefined) return;
  set({ prefs: { ...state.prefs, [key]: value } });
  // Sequential, so a quick double toggle can't land out of order.
  prefWrites = prefWrites.then(() => api("/preferences", { method: "PUT", body: JSON.stringify({ [key]: value }) }).then(() => {}));
}

// Records `s` as recently opened once its profile has loaded. `rowKey` is the
// key on the loaded header row: until it equals the subject's own key, the
// header still belongs to the previous subject (a pivot), so nothing is
// recorded and its label can't be filed under the new key.
export function useRecordRecent(s: InspectorSubject, rowKey: string | null | undefined, label: string | null | undefined): void {
  const { entity_type, entity_key } = subjectKey(s);
  const loaded = rowKey === entity_key;
  useEffect(() => {
    if (loaded) void recordRecent(s, label);
    // Once per opened subject, not per re-render of the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, entity_type, entity_key]);
}
