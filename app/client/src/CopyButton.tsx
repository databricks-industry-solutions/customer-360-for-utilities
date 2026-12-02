// "Copy" for a block of text (SQL), showing "Copied" briefly, or "Copy failed"
// when the clipboard refuses (no permission, insecure context).
import { useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1500);
  };
  return (
    <button type="button" className="focus-chip-btn copy-btn" onClick={() => void copy()}>
      {state === "copied" ? <><Check size={11} /> Copied</> : state === "failed" ? "Copy failed" : <><Copy size={11} /> Copy</>}
    </button>
  );
}
