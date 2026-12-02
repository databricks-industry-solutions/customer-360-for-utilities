// Parts of an Ask the Map answer that come from Genie itself: its chart, how
// it got the answer (explanation, steps, tables, SQL), and thumbs up / down
// stored on the Genie message (server/geniePlugin.ts /viz, /feedback).
import { useState } from "react";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { fmtNum } from "../format";
import { CopyButton } from "../CopyButton";
import type { GenieLogic } from "../genieTypes";

export type { GenieLogic };


// Genie's own chart (a PNG it renders). Hidden if it can't be fetched.
export function GenieChart({ conversationId, messageId, attachmentId }: {
  conversationId: string; messageId: string; attachmentId: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  const src = `/api/genie/viz/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}/${encodeURIComponent(attachmentId)}`;
  return (
    <a className="genie-chart" href={src} target="_blank" rel="noreferrer" title="Open the chart full size">
      <img src={src} alt="Genie's chart for this answer" loading="lazy" onError={() => setFailed(true)} />
    </a>
  );
}

// Steps arrive as a markdown list ("- a\n- b" or "1. a"): drop just the
// list markers, keeping numbers that are part of a step.
export function stepLines(steps: string): string[] {
  return steps.split("\n").map((l) => l.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, "").trim()).filter(Boolean);
}

export function GenieLogicPanel({ logic }: { logic: GenieLogic }) {
  const steps = logic.steps ? stepLines(logic.steps) : [];
  return (
    <details className="genie-logic">
      <summary>How Genie got this</summary>
      {logic.description && <p className="genie-logic-desc">{logic.description}</p>}
      {steps.length > 0 && (
        <ol className="genie-logic-steps">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
      )}
      {logic.tables && logic.tables.length > 0 && (
        <div className="genie-logic-tables">
          Tables: {logic.tables.map((t) => <code key={t}>{t.split(".").pop()}</code>)}
        </div>
      )}
      {logic.sql && (
        <>
          <div className="genie-logic-head">
            <span>
              SQL{logic.rowCount != null ? ` · ${fmtNum(logic.rowCount)} row${logic.rowCount === 1 ? "" : "s"}` : ""}
              {logic.truncated ? " (Genie returned the first rows only)" : ""}
            </span>
            <CopyButton text={logic.sql} />
          </div>
          <pre className="genie-logic-sql">{logic.sql}</pre>
        </>
      )}
      {logic.statementId && <div className="genie-logic-id" title="SQL statement id (query history)">Statement {logic.statementId}</div>}
    </details>
  );
}

type Rating = "POSITIVE" | "NEGATIVE" | "NONE";
// Ratings sent this page session, by message, so a remounted answer shows
// (and can clear) what Genie holds.
const sentRatings = new Map<string, Rating>();

export function GenieFeedback({ conversationId, messageId }: { conversationId: string; messageId: string }) {
  const [rating, setRatingState] = useState<Rating>(() => sentRatings.get(messageId) ?? "NONE");
  const setRating = (r: Rating) => { sentRatings.set(messageId, r); setRatingState(r); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const send = async (r: Rating) => {
    const next = rating === r ? "NONE" : r; // a second click clears it
    setBusy(true);
    setError(false);
    try {
      const res = await fetch("/api/genie/feedback", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, messageId, rating: next }),
      });
      if (res.ok) setRating(next); else setError(true);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="genie-feedback">
      <button type="button" className={`genie-fb-btn${rating === "POSITIVE" ? " on" : ""}`} disabled={busy}
        onClick={() => void send("POSITIVE")} aria-pressed={rating === "POSITIVE"} title="Good answer (sent to Genie)">
        <ThumbsUp size={12} />
      </button>
      <button type="button" className={`genie-fb-btn${rating === "NEGATIVE" ? " on" : ""}`} disabled={busy}
        onClick={() => void send("NEGATIVE")} aria-pressed={rating === "NEGATIVE"} title="Bad answer (sent to Genie)">
        <ThumbsDown size={12} />
      </button>
      {error && <span className="genie-fb-err">Couldn't send</span>}
    </span>
  );
}
