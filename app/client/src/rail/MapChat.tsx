// The Ask the Map panel over the map: the conversation, its scope line, and
// the question bar (always visible, even collapsed).
import type { RefObject } from "react";
import { ASK_MAP_EXAMPLES, ChatAnswer, type GenieTurn } from "./GenieAnswer";

export function MapChat({
  chatOpen, setChatOpen, chatBodyRef, genieTurns, resetGenie, focusActive, askInput, setAskInput, asking, askElapsed, submitAsk,
}: {
  chatOpen: boolean;
  setChatOpen: (f: (open: boolean) => boolean) => void;
  chatBodyRef: RefObject<HTMLDivElement | null>;
  genieTurns: GenieTurn[];
  resetGenie: () => void;
  focusActive: boolean;
  askInput: string;
  setAskInput: (v: string) => void;
  asking: boolean;
  askElapsed: number;
  submitAsk: (q?: string) => Promise<void>;
}) {
  return (
    <div className={`map-chat ${chatOpen ? "open" : "collapsed"}`}>
        <div
          className="map-chat-header"
          onClick={() => setChatOpen((o) => !o)}
          role="button"
          title={chatOpen ? "Collapse chat" : "Expand chat"}
        >
          <span className="map-chat-title"><span className="ask-map-spark">✦</span> Ask the map</span>
          <div className="map-chat-header-actions">
            {genieTurns.length > 0 && (
              <button
                type="button"
                className="map-chat-reset"
                onClick={(e) => { e.stopPropagation(); resetGenie(); }}
                title="Clear the conversation"
              >
                Clear
              </button>
            )}
            <span className="map-chat-chevron">{chatOpen ? "▾" : "▸"}</span>
          </div>
        </div>

        {chatOpen && (
          <div className="map-chat-body" ref={chatBodyRef}>
            {genieTurns.length === 0 ? (
              <div className="map-chat-empty">
                <div className="map-chat-empty-hint">
                  {focusActive
                    ? "Your focus group is the default scope — ask about them, or say “vs the whole territory” to compare."
                    : "Ask about the whole territory — or build a focus group (hex, draw, filters) and ask about just them."}
                </div>
                <div className="chat-suggestions">
                  {ASK_MAP_EXAMPLES.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className="chat-suggestion"
                      disabled={asking}
                      onClick={() => submitAsk(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              genieTurns.map((t) => (
                <div key={t.id} className="chat-turn">
                  <div className="chat-q">{t.question}</div>
                  <div className="chat-a">
                    {t.status === "thinking" && (
                      <div className="chat-thinking">
                        <span className="chat-dots"><i /><i /><i /></span>
                        Asking Genie… {askElapsed}s
                      </div>
                    )}
                    {t.status === "error" && <div className="chat-err">{t.error}</div>}
                    {t.status === "done" && <ChatAnswer turn={t} onAsk={asking ? undefined : (q) => void submitAsk(q)} />}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {/* Scope is conversational: answers default to the focus group when
            one is set, but you can just ask "…vs the whole territory" or
            about anything else and Genie adapts. No mode toggle. */}
        <div
          className="map-chat-scope"
          title={focusActive
            ? "Answers default to your focus group. Ask “vs the whole territory” (or anything broader) and Genie will adapt."
            : "Pick a focus group (hex / draw / attributes) to make it the default scope for your questions."}
        >
          <span className={`context-dot ${focusActive ? "selection" : "viewport"}`} />
          {focusActive
            ? "Answers focus on your group"
            : "Answers cover the whole territory"}
        </div>

        {/* The chat bar is always visible (even collapsed) so you can ask
            without expanding the panel first; the conversation history is what
            the header toggle shows/hides. */}
        <form className="map-chat-input" data-tour="chat-input" onSubmit={(e) => { e.preventDefault(); submitAsk(); }}>
          <input
            placeholder={genieTurns.length ? "Ask a follow-up…" : "e.g. customers who complain about high bills"}
            value={askInput}
            onChange={(e) => setAskInput(e.target.value)}
            disabled={asking}
          />
          <button type="submit" disabled={asking || !askInput.trim()}>{asking ? `…${askElapsed}s` : "Ask"}</button>
        </form>
    </div>
  );
}
