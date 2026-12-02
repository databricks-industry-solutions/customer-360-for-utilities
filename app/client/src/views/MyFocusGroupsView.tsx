// My Focus Groups: the user's saved focus groups as a readable list. Each card
// shows how the group is defined (and the SQL behind it), its key figures as of
// saving, and a write-up the user edits in place. "Open on map" loads it in the
// Explorer. The focus panel's ④ list manages the same groups.
import { useState } from "react";
import { MapPin } from "lucide-react";
import { CopyButton } from "../CopyButton";
import {
  FOCUS_NOTES_MAX, deleteFocusGroup, renameFocusGroup, setFocusGroupNotes, useAppState,
  type FocusGroupStats, type SavedFocusGroup,
} from "../appState";
import { describeDefinition } from "../map/savedGroups";
import { fmtSavedDate } from "../rail/SavedFocusGroups";
import { fmtKwh, fmtNum } from "../format";
import { unitLabel } from "../units";

type Write = Promise<{ ok: true } | { ok: false; error: string }>;

function Figures({ g }: { g: SavedFocusGroup }) {
  const s: FocusGroupStats = g.stats ?? {};
  const n = s.sampleSize ?? 0;
  const pct = (c: number | null | undefined) => (c == null || n <= 0 ? null : `${Math.round((c / n) * 100)}%`);
  const tiles: { label: string; value: string | null; sub?: string | null }[] = [
    { label: "Premises", value: g.locations != null ? fmtNum(g.locations) : null },
    { label: "Customers", value: g.customers != null ? fmtNum(g.customers) : null,
      sub: s.residential != null && s.commercial != null ? `${fmtNum(s.residential)} res · ${fmtNum(s.commercial)} com` : null },
    { label: "Payment stress", value: pct(s.paymentStressed) },
    { label: "Dissatisfied", value: pct(s.dissatisfied) },
    { label: "≥2 complaints", value: pct(s.complaints2plus) },
    { label: "Complaints 90d", value: s.complaints90d != null ? fmtNum(s.complaints90d) : null },
    { label: "Outage min/cust", value: s.avgOutageMin != null ? fmtNum(s.avgOutageMin, 0) : null },
    { label: "Digital adoption", value: s.digitalAdoption != null ? `${fmtNum(s.digitalAdoption, 0)}/100` : null },
    { label: "Avg monthly use", value: s.avgMonthlyKwh != null ? fmtKwh(s.avgMonthlyKwh) : null,
      sub: s.avgMonthlyKwh != null && s.territoryMonthlyKwh != null
        ? `territory ${fmtKwh(s.territoryMonthlyKwh)}` : null },
  ];
  const shown = tiles.filter((t) => t.value !== null);
  return (
    <>
      <div className="fg-figures">
        {shown.map((t) => (
          <div key={t.label} className="fg-figure">
            <div className="fg-figure-label">{t.label}</div>
            <div className="fg-figure-value">{t.value}</div>
            {t.sub && <div className="fg-figure-sub">{t.sub}</div>}
          </div>
        ))}
      </div>
      {(s.topThemes ?? []).length > 0 && (
        <div className="fg-themes">
          Top complaint themes: {(s.topThemes ?? []).map((t) => `${t.theme.replace(/_/g, " ")} (${fmtNum(t.n)})`).join(", ")}
        </div>
      )}
      {!g.stats && <div className="fg-muted">Saved before key figures were recorded; open it on the map to see them.</div>}
    </>
  );
}

function Logic({ g }: { g: SavedFocusGroup }) {
  const [sql, setSql] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    if (sql !== null) return;
    setError(null);
    try {
      const r = await fetch(`/api/me/focus-groups/${encodeURIComponent(g.group_id)}/sql`);
      const body = await r.json().catch(() => ({}));
      if (r.ok && typeof body.sql === "string") setSql(body.sql);
      else setError(typeof body.error === "string" ? body.error : "The SQL is unavailable right now.");
    } catch {
      setError("The SQL is unavailable right now.");
    }
  };
  const label = g.definition.kind === "sql" ? "Ask the Map query (written by Genie)"
    : g.definition.kind === "shape" ? "Equivalent SQL (the map matches the drawn area in the browser)"
    : "SQL";
  return (
    <details className="fg-logic" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open) void load(); }}>
      <summary>Show the logic</summary>
      <div className="fg-logic-head">
        <span>{label}</span>
        {sql && <CopyButton text={sql} />}
      </div>
      {error ? <div className="focus-save-error" role="alert">{error}</div>
        : sql === null ? <div className="fg-muted">Loading…</div>
        : <pre className="fg-sql">{sql}</pre>}
    </details>
  );
}

function Notes({ g }: { g: SavedFocusGroup }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(g.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    const out = await setFocusGroupNotes(g.group_id, text);
    setBusy(false);
    if (out.ok) setEditing(false); else setError(out.error);
  };
  if (!editing) {
    return (
      <button type="button" className={`fg-notes${g.notes ? "" : " empty"}`} onClick={() => { setText(g.notes ?? ""); setEditing(true); }}
        title="Edit the write-up">
        {g.notes || "Add a write-up…"}
      </button>
    );
  }
  return (
    <div className="fg-notes-edit">
      <textarea
        autoFocus aria-label={`Write-up for ${g.name}`} maxLength={FOCUS_NOTES_MAX} rows={5}
        value={text} onChange={(e) => setText(e.target.value)} disabled={busy}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false);
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
        }}
        placeholder="Why this group matters, what to do about it…"
      />
      <div className="fg-notes-actions">
        <span className="fg-muted">{text.length}/{FOCUS_NOTES_MAX}</span>
        <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
        <button type="button" className="focus-chip-btn" onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </div>
      {error && <div className="focus-save-error" role="alert">{error}</div>}
    </div>
  );
}

function GroupCard({ g, onOpen }: { g: SavedFocusGroup; onOpen: (g: SavedFocusGroup) => void }) {
  const [mode, setMode] = useState<"idle" | "rename" | "confirm-delete">("idle");
  const [name, setName] = useState(g.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Write) => {
    setBusy(true);
    setError(null);
    const out = await fn();
    setBusy(false);
    if (out.ok) setMode("idle"); else setError(out.error);
  };
  return (
    <div className="card fg-card">
      <div className="fg-card-head">
        {mode === "rename" ? (
          <form className="focus-save-form" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run(() => renameFocusGroup(g.group_id, name)); }}>
            <input autoFocus aria-label="New name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setMode("idle"); setName(g.name); } }} disabled={busy} />
            <button type="submit" className="focus-chip-btn" disabled={busy || !name.trim()}>Rename</button>
            <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => { setMode("idle"); setName(g.name); setError(null); }} disabled={busy}>Cancel</button>
          </form>
        ) : (
          <h2 className="fg-card-name">{g.name}</h2>
        )}
        <div className="fg-card-actions">
          <button type="button" className="focus-chip-btn" onClick={() => onOpen(g)} title="Make this the focus group on the map">
            <MapPin size={11} /> Open on map
          </button>
          {mode === "confirm-delete" ? (
            <>
              <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => void run(() => deleteFocusGroup(g.group_id))} disabled={busy}>Delete</button>
              <button type="button" className="focus-chip-btn" onClick={() => setMode("idle")} disabled={busy}>Keep</button>
            </>
          ) : mode === "idle" && (
            <>
              <button type="button" className="focus-chip-btn" onClick={() => { setName(g.name); setMode("rename"); }}>Rename</button>
              <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => setMode("confirm-delete")}>Delete…</button>
            </>
          )}
        </div>
      </div>
      {error && <div className="focus-save-error" role="alert">{error}</div>}
      <div className="fg-card-meta">
        {describeDefinition(g.definition)} · saved {fmtSavedDate(g.created_at)}
        {g.locations != null && <> · {fmtNum(g.locations)} {unitLabel(g.locations, "premise")} then</>}
      </div>
      <Notes g={g} />
      <Figures g={g} />
      <Logic g={g} />
    </div>
  );
}

export function MyFocusGroupsView({ onOpen }: { onOpen: (g: SavedFocusGroup) => void }) {
  const { available, focusGroups } = useAppState();
  return (
    <div className="fg-view">
      <div className="data-model-toolbar">
        <span className="data-model-field">
          <span>{focusGroups.length} saved focus group{focusGroups.length === 1 ? "" : "s"}</span>
        </span>
        <span className="fg-muted">Figures are as of saving. Opening a group on the map finds its current members.</span>
      </div>
      {!available ? (
        <div className="card fg-muted">Saved focus groups are unavailable right now.</div>
      ) : focusGroups.length === 0 ? (
        <div className="card fg-muted">None saved yet. Build a focus group on the Explorer map, then choose ⤓ Save focus.</div>
      ) : (
        <div className="fg-list">
          {focusGroups.map((g) => <GroupCard key={g.group_id} g={g} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  );
}
