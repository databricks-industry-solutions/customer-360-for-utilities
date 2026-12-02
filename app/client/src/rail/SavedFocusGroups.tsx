// The focus panel's saved focus groups: the name form that saves the active
// group, and the list of the user's groups (load, rename, delete). Groups are
// private to the user (appState.ts); loading one runs its definition again.
import { useState } from "react";
import { deleteFocusGroup, renameFocusGroup, type SavedFocusGroup } from "../appState";
import { describeDefinition } from "../map/savedGroups";
import { fmtNum } from "../format";
import { unitLabel } from "../units";

export function fmtSavedDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

// Name field + Save. onSave resolves to an error message, or null when saved.
// The Save button's tooltip (the context bar's and the focus panel's).
export function saveGroupTitle(canSave: boolean, saveable: boolean, focusActive: boolean): string {
  return canSave ? "Save this focus group to load it again later"
    : saveable || !focusActive ? "Available once the focus group is counted"
    : "This focus group can't be saved: too many hexes, or drawn before the map finished loading";
}

export function SaveGroupForm({ initialName, onSave, onCancel }: {
  initialName: string;
  onSave: (name: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName.slice(0, 80));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const err = await onSave(name);
      if (err) setError(err);
    } catch {
      setError("Couldn't save that focus group. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="focus-save-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input
        autoFocus
        aria-label="Focus group name"
        maxLength={80}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}
        disabled={busy}
      />
      <button type="submit" className="focus-chip-btn" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" className="focus-chip-btn focus-chip-clear" onClick={onCancel} disabled={busy}>Cancel</button>
      {error && <div className="focus-save-error" role="alert">{error}</div>}
    </form>
  );
}

function GroupRow({ g, active, onLoad }: { g: SavedFocusGroup; active: boolean; onLoad: (g: SavedFocusGroup) => Promise<void> }) {
  const [mode, setMode] = useState<"idle" | "rename" | "confirm-delete">("idle");
  const [name, setName] = useState(g.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    setError(null);
    const out = await fn();
    setBusy(false);
    if (out.ok) setMode("idle"); else setError(out.error);
  };
  const meta = [
    describeDefinition(g.definition),
    g.locations !== null ? `${fmtNum(g.locations)} ${unitLabel(g.locations, "premise")}` : null,
    fmtSavedDate(g.created_at),
  ].filter(Boolean).join(" · ");

  if (mode === "rename") {
    return (
      <li className="saved-group">
        <form className="focus-save-form" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run(() => renameFocusGroup(g.group_id, name)); }}>
          <input autoFocus aria-label="New name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setMode("idle"); setName(g.name); } }} disabled={busy} />
          <button type="submit" className="focus-chip-btn" disabled={busy || !name.trim()}>Rename</button>
          <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => { setMode("idle"); setName(g.name); setError(null); }} disabled={busy}>Cancel</button>
          {error && <div className="focus-save-error" role="alert">{error}</div>}
        </form>
      </li>
    );
  }
  return (
    <li className={`saved-group${active ? " active" : ""}`}>
      <button
        type="button"
        className="saved-group-load"
        onClick={async () => { setBusy(true); await onLoad(g); setBusy(false); }}
        disabled={busy}
        title={active ? "This focus group is active" : "Make this the focus group"}
      >
        <span className="saved-group-name">{g.name}</span>
        <span className="saved-group-meta">{meta}</span>
      </button>
      <div className="saved-group-actions">
        {mode === "confirm-delete" ? (
          <>
            <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => void run(() => deleteFocusGroup(g.group_id))} disabled={busy}>Delete</button>
            <button type="button" className="focus-chip-btn" onClick={() => setMode("idle")} disabled={busy}>Keep</button>
          </>
        ) : (
          <>
            <button type="button" className="focus-chip-btn" onClick={() => { setName(g.name); setMode("rename"); }} disabled={busy}>Rename</button>
            <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => setMode("confirm-delete")} disabled={busy}>Delete…</button>
          </>
        )}
      </div>
      {error && <div className="focus-save-error" role="alert">{error}</div>}
    </li>
  );
}

export function SavedGroupsSection({ groups, activeId, note, onLoad }: {
  groups: SavedFocusGroup[];
  activeId: string | null;
  note: string | null;
  onLoad: (g: SavedFocusGroup) => Promise<void>;
}) {
  return (
    <div className="focus-section">
      <div className="focus-section-label">④ My focus groups</div>
      {note && <div className="focus-save-error" role="alert">{note}</div>}
      {groups.length === 0 ? (
        <div className="focus-hint-sm">None saved yet. Build a focus group, then choose Save… above.</div>
      ) : (
        <ul className="saved-groups">
          {groups.map((g) => <GroupRow key={g.group_id} g={g} active={g.group_id === activeId} onLoad={onLoad} />)}
        </ul>
      )}
      <div className="focus-hint-sm">Loading a group finds its current members, so counts can change as the data does.</div>
    </div>
  );
}
