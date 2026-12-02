// Ask the Map: the Genie conversation, scoped to the focus group when one
// is active. A customer-set answer becomes the focus group.
import { useCallback, useEffect, useRef, useState } from "react";
import type { PointRow } from "../mapTypes";
import type { FocusDef } from "../map/focusTypes";
import type { GenieTurn } from "./GenieAnswer";

export function useAskTheMap({ focusActive, sessionId, writeFocus, onCustomerSet, askRequest }: {
  focusActive: boolean;
  sessionId: string;
  writeFocus: (def: FocusDef, label: string) => unknown;
  // A customer-set answer arrived: the caller drops its single-subject focus.
  onCustomerSet: () => void;
  // A question to ask, from a Documentation example (ts makes a repeat a new one).
  askRequest?: { question: string; ts: number } | null;
}) {
  // "Ask the map" — a conversational Genie chat scoped to the visible area
  // (+ filters). Each turn is a question and its answer: a text narrative, a
  // result table, and/or a matched customer set rendered as dots.
  const [askInput, setAskInput] = useState("");
  const [asking, setAsking] = useState(false);
  const [askElapsed, setAskElapsed] = useState(0);
  const [genieConversationId, setGenieConversationId] = useState<string | null>(null);
  const [genieTurns, setGenieTurns] = useState<GenieTurn[]>([]);
  // Genie was told about this session's focus cohort in this conversation.
  // The note names app_focus_set for the session, which Genie reads when it
  // runs, so a changed cohort needs no new note; a cleared one does.
  const genieFocusToldRef = useRef(false);
  // Open by default so "Ask the map" is visible (and obviously a chat) on first
  // load, not hidden behind a collapsed header.
  const [chatOpen, setChatOpen] = useState(true);
  const chatBodyRef = useRef<HTMLDivElement | null>(null);

  const submitAsk = useCallback(async (overrideQuestion?: string) => {
    // Accepts an explicit question (e.g. an empty-state suggestion chip) so
    // callers don't have to round-trip through askInput state — setAskInput
    // followed by submitAsk() in the same handler would still see the old
    // askInput, since this callback's closure only refreshes on next render.
    const q = (overrideQuestion ?? askInput).trim();
    if (!q || asking) return;
    const turnId = Date.now();
    setAsking(true);
    setAskInput("");
    setChatOpen(true);
    // Show the question + a "thinking" answer immediately so the user always
    // sees that their question registered while Genie runs.
    setGenieTurns((prev) => [...prev, { id: turnId, question: q, status: "thinking" }]);
    setAskElapsed(0);
    const t0 = Date.now();
    const timer = setInterval(() => setAskElapsed(Math.round((Date.now() - t0) / 1000)), 500);
    const patch = (p: Partial<GenieTurn>) =>
      setGenieTurns((prev) => prev.map((t) => (t.id === turnId ? { ...t, ...p } : t)));
    try {
      const resp = await fetch("/api/genie/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: q,
          conversationId: genieConversationId,
          // "Ask the map" defaults to the focus group when one is active (the
          // server tells Genie it's a labeled segment and to default to it, but
          // to honor "compare" / "vs territory" / "everyone" phrasing in the
          // question itself). With no cohort, it runs across the whole territory.
          sessionId: focusActive ? sessionId : undefined,
          includeFocus: !genieConversationId || !genieFocusToldRef.current,
          focusCleared: !focusActive && genieFocusToldRef.current,
        }),
      });
      // A proxy error page isn't JSON.
      const data = await resp.json().catch(() => ({ error: `Genie is unavailable right now (${resp.status}). Try again.` }));
      // A timed-out ask keeps its conversation (Genie may still finish it).
      if (data.conversationId) setGenieConversationId(data.conversationId);
      if (!resp.ok || data.error) throw new Error(data.error || `Request failed (${resp.status})`);
      // Genie now has the cohort note if one is active (a restarted
      // conversation gets it too), or the cleared note if not.
      genieFocusToldRef.current = focusActive;
      const genieParts: Partial<GenieTurn> = {
        restarted: !!data.restarted,
        conversationId: data.conversationId, messageId: data.messageId,
        logic: data.logic, vizAttachmentId: data.vizAttachmentId, suggestedQuestions: data.suggestedQuestions,
      };
      if (data.hasCustomerId && (data.customerIds || []).length > 0) {
        // Customer-set answer → dots on the map + group in the right rail.
        // Drop any single-customer drill / hex focus so the group panel wins
        // (same precedence rule as drawing a fresh box/lasso).
        onCustomerSet();
        patch({
          ...genieParts,
          status: "done",
          customers: (data.customers ?? []) as PointRow[],
          count: data.count,
          truncated: !!data.truncated,
          text: data.text || undefined,
        });
        // Auto-promote the answer to the focus cohort (query-defined, so it
        // scales). Only customer-set answers reach here — a "compare vs
        // territory" question returns aggregates, not a customer set, so it
        // never lands in this branch to be wrongly promoted.
        if (typeof data.sql === "string" && data.sql.trim()) {
          writeFocus({ sql: data.sql, sqlSig: typeof data.sqlSig === "string" ? data.sqlSig : undefined }, q.length > 40 ? `${q.slice(0, 40)}…` : q);
        }
      } else if (data.text || (data.rows && data.rows.length > 0)) {
        // Analytical / aggregate answer → text + result table in the chat.
        patch({
          ...genieParts,
          status: "done",
          text: data.text || "",
          columns: (data.columns || []) as string[],
          rows: (data.rows || []) as (string | null)[][],
        });
      } else {
        patch({ status: "error", error: "No answer for that. Try rephrasing, or zoom to the area you mean." });
      }
    } catch (e) {
      patch({ status: "error", error: e instanceof Error ? e.message : String(e) });
    } finally {
      clearInterval(timer);
      setAsking(false);
    }
  }, [askInput, asking, genieConversationId, focusActive, sessionId, writeFocus, onCustomerSet]);

  // An example question from the Documentation page. While Genie is busy with
  // another question it waits, and is asked when that one finishes.
  const askRequestTs = useRef(0);
  useEffect(() => {
    if (!askRequest || askRequest.ts === askRequestTs.current) return;
    setChatOpen(true);
    if (asking) return;
    askRequestTs.current = askRequest.ts;
    void submitAsk(askRequest.question);
  }, [askRequest, asking, submitAsk]);

  const resetGenie = useCallback(() => {
    setGenieTurns([]);
    setGenieConversationId(null);
    genieFocusToldRef.current = false;
  }, []);

  // Keep the conversation scrolled to the latest turn.
  useEffect(() => {
    const el = chatBodyRef.current;
    if (el && chatOpen) el.scrollTop = el.scrollHeight;
  }, [genieTurns, asking, chatOpen]);

  return { askInput, setAskInput, asking, askElapsed, genieTurns, chatOpen, setChatOpen, chatBodyRef, submitAsk, resetGenie };
}
