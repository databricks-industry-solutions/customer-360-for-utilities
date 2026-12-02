import { useEffect, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MessageCircleQuestion } from "lucide-react";
import { WorkspaceGuide } from "../docs/WorkspaceGuide";
import { linkTarget, resolveWs, type WorkspaceResources } from "../docs/workspaceLinks";
import { GROUPS, TOPICS } from "../docs/pages";

// In-app documentation. Pages are markdown (client/src/docs/*.md) except
// "Where everything lives", which is built from this deployment's ids.
// Link schemes inside the markdown:
//   doc:<page-id>   switch page
//   app:<view-id>   open a left-nav view
//   ws:<ref>        open a workspace asset (refs in docs/workspaceLinks.ts)
//   ask:<question>  ask it in Ask the Map, e.g. [text](<ask:How many …?>)
const SCHEMES = ["doc:", "app:", "ws:", "ask:"];

// react-markdown drops any link protocol it doesn't know (the href becomes
// ""), which would kill the schemes above. Keep ours; everything else goes
// through the default sanitizer.
function urlTransform(url: string): string {
  return SCHEMES.some((s) => url.startsWith(s)) ? url : defaultUrlTransform(url);
}

export function DocumentationView({
  onOpenView,
  onAsk,
}: {
  onOpenView: (viewId: string) => void;
  onAsk: (question: string) => void;
}) {
  const [activeId, setActiveId] = useState(TOPICS[0].id);
  const active = TOPICS.find((p) => p.id === activeId) ?? TOPICS[0];
  const [ws, setWs] = useState<WorkspaceResources | null>(null);
  const [wsError, setWsError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/config/workspace")
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        return body as WorkspaceResources;
      })
      .then((d) => { if (live) setWs(d); })
      .catch((e: unknown) => { if (live) setWsError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, []);

  const components = {
    a({ node: _node, href, children, ...props }: { node?: unknown; href?: string; children?: ReactNode }) {
      if (href?.startsWith("ws:")) {
        const url = ws ? resolveWs(ws, linkTarget(href, "ws:")) : null;
        return url
          ? <a href={url} target="_blank" rel="noreferrer" className="doc-ws-link">{children}</a>
          : <span className="doc-ws-missing" title="Not available in this deployment">{children}</span>;
      }
      if (href && SCHEMES.some((s) => href.startsWith(s))) {
        const go = () => {
          if (href.startsWith("doc:")) {
            const id = linkTarget(href, "doc:");
            if (TOPICS.some((p) => p.id === id)) setActiveId(id);
          } else if (href.startsWith("app:")) {
            onOpenView(linkTarget(href, "app:"));
          } else if (href.startsWith("ask:")) {
            onAsk(linkTarget(href, "ask:"));
          }
        };
        const isAsk = href.startsWith("ask:");
        return (
          <button type="button" className={isAsk ? "doc-ask-link" : "doc-inline-link"} onClick={go}>
            {isAsk && <MessageCircleQuestion size={13} aria-hidden="true" />}
            {children}
          </button>
        );
      }
      return <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>;
    },
  };

  return (
    <div className="documentation-view">
      <nav className="doc-toc">
        {GROUPS.map((g) => (
          <div key={g.id} className="doc-toc-group">
            <div className="doc-toc-group-label">{g.label}</div>
            {TOPICS.filter((t) => t.group === g.id).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`doc-toc-item${t.id === activeId ? " active" : ""}`}
                onClick={() => setActiveId(t.id)}
              >
                <t.icon size={15} />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="doc-content card">
        {active.content === undefined
          ? <WorkspaceGuide ws={ws} wsError={wsError} />
          : (
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform}>
              {active.content}
            </ReactMarkdown>
          )}
      </div>
    </div>
  );
}
