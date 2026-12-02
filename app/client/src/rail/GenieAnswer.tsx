// The Ask the Map conversation: its turns and the answer bubble.
import { formatUnitCount } from "../units";
import { fmtNum } from "../format";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PointRow } from "../mapTypes";
import type { GenieLogic } from "../genieTypes";
import { GenieChart, GenieFeedback, GenieLogicPanel } from "./GenieAnswerParts";

// Genie text can quote data; an image in it would make the browser request
// an arbitrary URL (with whatever the URL carries). Render none.
const NO_IMAGES = { img: () => null };

// Starter prompts for the empty chat state — mirrors the Genie space's own
// SAMPLE_QUESTIONS (app/setup/01_create_genie_space.py) so the two surfaces
// stay consistent.
export const ASK_MAP_EXAMPLES = [
  "Show me the customers who complain about high bills",
  "Which customers are payment-stressed and have filed 2 or more complaints in the last 90 days?",
  "How many critical-care customers had more than 4 hours of outages in the last 90 days?",
];

// One turn of the "Ask the map" conversation: the question, and — once it
// resolves — Genie's answer, which can be a text narrative, a result table,
// and/or a matched customer set (rendered as dots + listed in the right rail).
export interface GenieTurn {
  id: number;
  question: string;
  status: "thinking" | "done" | "error";
  text?: string;
  columns?: string[];
  rows?: (string | null)[][];
  customers?: PointRow[];
  count?: number;
  // Genie hit its row cap (GENIE_ROW_CAP) before returning all matches — the
  // answer is a partial sample, not the full match set.
  truncated?: boolean;
  error?: string;
  // The Genie message this answer is (feedback, chart), and how Genie got it.
  conversationId?: string;
  messageId?: string;
  logic?: GenieLogic;
  vizAttachmentId?: string;
  suggestedQuestions?: string[];
  // Genie had lost the conversation, so this answer started a new one.
  restarted?: boolean;
}

// ────────────────────────────────────────────────────────────────────
// Chat answer bubble — renders one Genie turn's response inside the chat:
// a matched-customer summary, and/or a text narrative + compact result table.
// ────────────────────────────────────────────────────────────────────

// The question explicitly asks for identifiers or a list, so Genie's own reply
// (which names example customer ids) is what the user wants to read.
export const ASKS_FOR_IDS_RE = /\b(ids?|identifiers?|list|customer numbers?|account numbers?)\b/i;
// Ids shown under "Show IDs" in a customer-set answer.
export const CHAT_ID_LIST_CAP = 50;

export function ChatAnswer({ turn, onAsk }: { turn: GenieTurn; onAsk?: (q: string) => void }) {
  const { columns, rows, customers, truncated } = turn;
  const hasTable = !!columns && columns.length > 0 && !!rows && rows.length > 0;
  const matched = customers && customers.length > 0;
  // `customers` is premise-grain (one row per current premise — a multi-site
  // commercial customer paints a dot on every site, see enrichCustomers()),
  // so it matches the map dots and the rail headline. The distinct-customer
  // count is derived from the same rows (not turn.count, which is Genie's raw
  // customer_id count) so the sentence always agrees with what's on screen.
  const premiseCount = customers?.length ?? 0;
  const customerCount = customers ? new Set(customers.map((c) => c.customer_id)).size : 0;
  const grainsDiverge = matched && customerCount !== premiseCount;
  // For a customer-set answer our count line is the summary. Genie's reply
  // restates a count (at its own grain) and lists ~5 example customer_ids, so
  // it is shown only when the question asked for ids or a list; otherwise the
  // ids sit behind "Show IDs".
  const text = matched && !ASKS_FOR_IDS_RE.test(turn.question) ? undefined : turn.text;
  // One row per distinct customer (customers is premise-grain), first account seen.
  const ids: [string, string][] = [];
  if (matched) {
    const seen = new Set<string>();
    for (const c of customers!) {
      const cid = c.customer_id ?? "";
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      ids.push([cid, c.account_number]);
      if (ids.length >= CHAT_ID_LIST_CAP) break;
    }
  }
  return (
    <>
      {turn.restarted && (
        <div className="chat-a-text subtle">Genie had lost the earlier conversation, so this answer starts a new one without that context.</div>
      )}
      {matched && (
        <div className="chat-a-text">
          Found{truncated ? " the first" : ""}{" "}
          <strong>{formatUnitCount(fmtNum(customerCount), customerCount, "customer")}</strong>
          {grainsDiverge && (
            <> across <strong>{formatUnitCount(fmtNum(premiseCount), premiseCount, "premise")}</strong></>
          )} — highlighted on
          the map and listed on the right. Pan/zoom or ask a follow-up to narrow further.
        </div>
      )}
      {matched && !text && (
        <details className="chat-ids">
          <summary>Show IDs</summary>
          <table className="genie-answer-table">
            <thead><tr><th>customer id</th><th>account</th></tr></thead>
            <tbody>
              {ids.map(([cid, acct]) => <tr key={cid}><td>{cid}</td><td>{acct}</td></tr>)}
            </tbody>
          </table>
          {customerCount > ids.length && <div className="chat-table-more">first {ids.length} of {fmtNum(customerCount)}</div>}
        </details>
      )}
      {text && (
        <div className="chat-a-text chat-a-md">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={NO_IMAGES}>{text}</ReactMarkdown>
        </div>
      )}
      {hasTable && (
        <div className="chat-table-wrap">
          <table className="genie-answer-table">
            <thead>
              <tr>{columns!.map((c) => <th key={c}>{c.replace(/_/g, " ")}</th>)}</tr>
            </thead>
            <tbody>
              {rows!.slice(0, 50).map((r, i) => (
                <tr key={i}>{r.map((v, j) => <td key={j}>{v ?? "—"}</td>)}</tr>
              ))}
            </tbody>
          </table>
          {rows!.length > 50 && <div className="chat-table-more">first 50 rows</div>}
        </div>
      )}
      {!matched && !text && !hasTable && (
        <div className="chat-a-text subtle">Genie didn't return a displayable answer. Try rephrasing.</div>
      )}
      {/* A customer set's chart is a map of the same dots, so only other answers show one. */}
      {!matched && turn.vizAttachmentId && turn.conversationId && turn.messageId && (
        <GenieChart conversationId={turn.conversationId} messageId={turn.messageId} attachmentId={turn.vizAttachmentId} />
      )}
      {turn.logic?.sql && <GenieLogicPanel logic={turn.logic} />}
      <div className="chat-a-foot">
        {turn.conversationId && turn.messageId && <GenieFeedback conversationId={turn.conversationId} messageId={turn.messageId} />}
      </div>
      {onAsk && (turn.suggestedQuestions ?? []).length > 0 && (
        <div className="chat-suggest">
          {(turn.suggestedQuestions ?? []).slice(0, 3).map((q) => (
            <button key={q} type="button" className="chat-suggest-btn" onClick={() => onAsk(q)}>{q}</button>
          ))}
        </div>
      )}
    </>
  );
}
