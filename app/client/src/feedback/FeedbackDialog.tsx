import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { MessageSquarePlus, X } from "lucide-react";
import { burnAnnotations, normalise, type Annotation, type AnnotationKind } from "./annotate";
import { captureScreen, CaptureError, CAPTURE_IGNORE_ATTR } from "./capture";
import { collectFeedbackContext } from "./registry";
import { encodeEnvelope, FEEDBACK_CONTENT_TYPE, MAX_PNG_BYTES } from "./envelope";

// Submit Feedback: top-bar button → capture the
// screen → draw Highlight / Redact boxes → message → send. The preview canvas
// shows the burned-in image, which is exactly the PNG that is uploaded.
// "Thanks — sent" only after the server confirms both durable writes; a
// retry reuses the same feedback_id, so it can't create a second record.

type Phase =
  | { kind: "closed" }
  | { kind: "capturing" }
  | { kind: "capture_failed"; message: string }
  | { kind: "edit"; error?: string; retryable?: boolean }
  | { kind: "sending" }
  | { kind: "sent" };

interface Session {
  feedbackId: string;
  base: ImageData;
  width: number;
  height: number;
  route: string;
  context: Record<string, unknown>;
  mapBlank: boolean;
}

export const MAX_MESSAGE = 4000;

// PNG of `c`, scaled down until it fits the upload limit (a large, busy
// screen can exceed 10 MiB at 1x). Redactions are burned in before this, so a
// smaller copy stays redacted.
async function fittedPng(c: HTMLCanvasElement): Promise<Blob> {
  let src = c;
  for (let attempt = 0; attempt < 4; attempt++) {
    const blob = await new Promise<Blob | null>((res) => src.toBlob(res, "image/png"));
    if (!blob) throw new Error("PNG export failed");
    if (blob.size <= MAX_PNG_BYTES) return blob;
    const next = document.createElement("canvas");
    next.width = Math.max(1, Math.floor(src.width * 0.75));
    next.height = Math.max(1, Math.floor(src.height * 0.75));
    next.getContext("2d")!.drawImage(src, 0, 0, next.width, next.height);
    src = next;
  }
  throw new Error("screenshot too large");
}

function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Fallback for non-secure contexts (local http): RFC 4122 v4 from getRandomValues.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function FeedbackButton() {
  const [phase, setPhase] = useState<Phase>({ kind: "closed" });
  const session = useRef<Session | null>(null);

  const start = useCallback(async () => {
    setPhase({ kind: "capturing" });
    // Context is read at the moment of capture so it matches the screenshot.
    const route = `${window.location.pathname}${window.location.search}`;
    const context = collectFeedbackContext();
    try {
      const { canvas: shot, mapBlank } = await captureScreen();
      const ctx = shot.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new CaptureError("Couldn't read the screenshot. Try again.");
      session.current = {
        feedbackId: newId(),
        base: ctx.getImageData(0, 0, shot.width, shot.height),
        width: shot.width,
        height: shot.height,
        route,
        context,
        mapBlank,
      };
      setPhase({ kind: "edit" });
    } catch (e) {
      session.current = null;
      setPhase({ kind: "capture_failed", message: e instanceof CaptureError ? e.message : "Couldn't capture the screen. Try again." });
    }
  }, []);

  const close = useCallback(() => { session.current = null; setPhase({ kind: "closed" }); }, []);

  return (
    <>
      <button
        type="button"
        className="theme-toggle feedback-button"
        onClick={() => void start()}
        disabled={phase.kind === "capturing"}
        aria-busy={phase.kind === "capturing"}
        title="Send feedback with a screenshot of this screen"
      >
        {/* The label doesn't change while capturing: the button is in the shot. */}
        <MessageSquarePlus size={14} aria-hidden="true" /> Feedback
      </button>
      {phase.kind === "capture_failed" && (
        <FeedbackShell onClose={close} busy={false}>
          <div className="feedback-error" role="alert">{phase.message}</div>
          <div className="feedback-actions">
            <button type="button" className="theme-toggle" onClick={close}>Cancel</button>
            <button type="button" className="feedback-primary" onClick={() => void start()}>Try again</button>
          </div>
        </FeedbackShell>
      )}
      {(phase.kind === "edit" || phase.kind === "sending" || phase.kind === "sent") && session.current && (
        <FeedbackEditor session={session.current} phase={phase} setPhase={setPhase} onClose={close} onRecapture={() => void start()} />
      )}
    </>
  );
}

function FeedbackShell({ children, onClose, busy }: { children: React.ReactNode; onClose: () => void; busy: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);
  return (
    <div className="feedback-overlay" {...{ [CAPTURE_IGNORE_ATTR]: "" }}>
      <div className="feedback-dialog" role="dialog" aria-modal="true" aria-labelledby="feedback-title">
        <div className="feedback-head">
          <h2 id="feedback-title">Send feedback</h2>
          <button type="button" className="feedback-close" onClick={onClose} disabled={busy} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function FeedbackEditor({
  session, phase, setPhase, onClose, onRecapture,
}: {
  session: Session;
  phase: Phase;
  setPhase: (p: Phase) => void;
  onClose: () => void;
  onRecapture: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [tool, setTool] = useState<AnnotationKind>("highlight");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [message, setMessage] = useState("");
  const dragFrom = useRef<{ x: number; y: number } | null>(null);
  const busy = phase.kind === "sending";
  const locked = busy || phase.kind === "sent";

  // Redraw the burned preview whenever the boxes change.
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const id = requestAnimationFrame(() => {
      const ctx = c.getContext("2d");
      if (!ctx) return;
      const img = new ImageData(new Uint8ClampedArray(session.base.data), session.width, session.height);
      burnAnnotations(img.data, session.width, session.height, draft ? [...annotations, draft] : annotations);
      ctx.putImageData(img, 0, 0);
    });
    return () => cancelAnimationFrame(id);
  }, [annotations, draft, session]);

  const toImage = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * session.width,
      y: ((e.clientY - r.top) / r.height) * session.height,
    };
  };
  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (locked) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragFrom.current = toImage(e);
  };
  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const from = dragFrom.current;
    if (!from) return;
    const p = toImage(e);
    setDraft({ kind: tool, x: from.x, y: from.y, w: p.x - from.x, h: p.y - from.y });
  };
  const onUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const from = dragFrom.current;
    dragFrom.current = null;
    setDraft(null);
    if (!from) return;
    const p = toImage(e);
    const a = normalise({ kind: tool, x: from.x, y: from.y, w: p.x - from.x, h: p.y - from.y }, session.width, session.height);
    // Ignore clicks and slivers.
    if (a && a.w >= 4 && a.h >= 4) setAnnotations((xs) => [...xs, a]);
  };

  const send = async () => {
    const c = canvasRef.current;
    if (!c || !message.trim()) return;
    setPhase({ kind: "sending" });
    try {
      // Burn the final boxes into a fresh canvas (no draft) and export.
      const out = document.createElement("canvas");
      out.width = session.width; out.height = session.height;
      const octx = out.getContext("2d");
      if (!octx) throw new Error("canvas unavailable");
      const img = new ImageData(new Uint8ClampedArray(session.base.data), session.width, session.height);
      burnAnnotations(img.data, session.width, session.height, annotations);
      octx.putImageData(img, 0, 0);
      const blob = await fittedPng(out);
      const body = encodeEnvelope(
        {
          feedback_id: session.feedbackId,
          message: message.trim(),
          route: session.route.slice(0, 500),
          app_context: { ...session.context, annotations: annotations.map((a) => a.kind) },
        },
        new Uint8Array(await blob.arrayBuffer()),
      );
      const r = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": FEEDBACK_CONTENT_TYPE },
        body: new Blob([body as BlobPart]),
      });
      if (r.ok) { setPhase({ kind: "sent" }); return; }
      let msg = `Feedback couldn't be sent (${r.status}).`;
      let retryable = r.status >= 500;
      try {
        const j = await r.json();
        if (typeof j.error === "string") msg = j.error;
        if (typeof j.retryable === "boolean") retryable = j.retryable;
      } catch { /* not JSON */ }
      setPhase({ kind: "edit", error: msg, retryable });
    } catch (e) {
      const tooBig = e instanceof Error && e.message === "screenshot too large";
      setPhase({
        kind: "edit",
        error: tooBig ? "The screenshot is too large to send, even scaled down." : "Feedback couldn't be sent: the connection failed.",
        retryable: !tooBig,
      });
    }
  };

  const error = phase.kind === "edit" ? phase.error : undefined;
  const retryable = phase.kind === "edit" && phase.retryable;

  return (
    <FeedbackShell onClose={onClose} busy={busy}>
      {phase.kind === "sent" ? (
        <>
          <div className="feedback-sent" role="status">Thanks — sent.</div>
          <div className="feedback-actions">
            <button type="button" className="feedback-primary" onClick={onClose} autoFocus>Close</button>
          </div>
        </>
      ) : (
        <>
          <div className="feedback-tools" role="group" aria-label="Annotation tool">
            <span className="feedback-tools-label">Drag on the screenshot to</span>
            {(["highlight", "redact"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`feedback-tool${tool === k ? " active" : ""}`}
                aria-pressed={tool === k}
                onClick={() => setTool(k)}
                disabled={locked}
              >
                {k === "highlight" ? "Highlight" : "Redact"}
              </button>
            ))}
            {annotations.length > 0 && (
              <ul className="feedback-boxes" aria-label="Boxes">
                {annotations.map((a, i) => (
                  <li key={i} className={`feedback-box feedback-box-${a.kind}`}>
                    {a.kind === "highlight" ? "Highlight" : "Redact"} {i + 1}
                    <button
                      type="button"
                      aria-label={`Remove ${a.kind} ${i + 1}`}
                      onClick={() => setAnnotations((xs) => xs.filter((_, j) => j !== i))}
                      disabled={locked}
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {session.mapBlank && (
            <div className="feedback-warning" role="status">
              The map looked blank when this was captured. If it should show data, wait for it to load and{" "}
              <button type="button" className="inline-alert-retry" onClick={onRecapture} disabled={locked}>Recapture</button>
            </div>
          )}
          <div className="feedback-stage">
            <canvas
              ref={canvasRef}
              className="feedback-canvas"
              width={session.width}
              height={session.height}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={() => { dragFrom.current = null; setDraft(null); }}
              aria-label="Screenshot that will be sent"
            />
          </div>
          <label className="feedback-label" htmlFor="feedback-message">What happened, or what would help?</label>
          <textarea
            id="feedback-message"
            className="feedback-message"
            value={message}
            maxLength={MAX_MESSAGE}
            rows={3}
            onChange={(e) => setMessage(e.target.value)}
            disabled={locked}
            autoFocus
          />
          <p className="feedback-consent">
            The screenshot exactly as shown above, your message, your user name and the app's current view
            (selection, layer, filters) are saved in Databricks for the app team to review, and kept for 90 days.
            Redact anything you don't want to share.
          </p>
          {error && <div className="feedback-error" role="alert">{error}</div>}
          <div className="feedback-actions">
            <button type="button" className="theme-toggle" onClick={onClose} disabled={busy}>Cancel</button>
            <button
              type="button"
              className="feedback-primary"
              onClick={() => void send()}
              disabled={busy || !message.trim()}
            >
              {busy ? "Sending…" : retryable ? "Retry" : "Send"}
            </button>
          </div>
        </>
      )}
    </FeedbackShell>
  );
}
