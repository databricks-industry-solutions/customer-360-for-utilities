// Burning annotations into the screenshot. Pure
// RGBA-buffer code so the unit tests can check pixels under Node; the dialog
// runs it on the canvas's ImageData, so the preview is the exact image sent.
//
// Redact: a solid black rectangle; the pixels underneath are gone. Highlight:
// an outline; everything inside stays visible. This is a privacy aid for the
// person submitting, not a security boundary.

export type AnnotationKind = "highlight" | "redact";
export interface Annotation { kind: AnnotationKind; x: number; y: number; w: number; h: number }

export const HIGHLIGHT_RGB: [number, number, number] = [245, 158, 11];
export const HIGHLIGHT_STROKE = 3;

// Clamp to the image and normalise a rectangle drawn in any direction.
export function normalise(a: Annotation, width: number, height: number): Annotation | null {
  const x0 = Math.max(0, Math.min(width, Math.round(Math.min(a.x, a.x + a.w))));
  const y0 = Math.max(0, Math.min(height, Math.round(Math.min(a.y, a.y + a.h))));
  const x1 = Math.max(0, Math.min(width, Math.round(Math.max(a.x, a.x + a.w))));
  const y1 = Math.max(0, Math.min(height, Math.round(Math.max(a.y, a.y + a.h))));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { kind: a.kind, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function fill(px: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  for (let y = y0; y < y1; y++) {
    let i = (y * width + x0) * 4;
    for (let x = x0; x < x1; x++, i += 4) {
      px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2]; px[i + 3] = 255;
    }
  }
}

// Highlights are drawn first, then redactions, so a redaction always wins
// where the two overlap.
export function burnAnnotations(px: Uint8ClampedArray, width: number, height: number, annotations: Annotation[]): void {
  if (px.length !== width * height * 4) throw new Error("pixel buffer does not match dimensions");
  const rects = annotations.map((a) => normalise(a, width, height)).filter((a): a is Annotation => a !== null);
  for (const a of rects.filter((r) => r.kind === "highlight")) {
    const s = Math.min(HIGHLIGHT_STROKE, Math.floor(a.w / 2) || 1, Math.floor(a.h / 2) || 1);
    const x1 = a.x + a.w, y1 = a.y + a.h;
    fill(px, width, a.x, a.y, x1, a.y + s, HIGHLIGHT_RGB);
    fill(px, width, a.x, y1 - s, x1, y1, HIGHLIGHT_RGB);
    fill(px, width, a.x, a.y, a.x + s, y1, HIGHLIGHT_RGB);
    fill(px, width, x1 - s, a.y, x1, y1, HIGHLIGHT_RGB);
  }
  for (const a of rects.filter((r) => r.kind === "redact")) fill(px, width, a.x, a.y, a.x + a.w, a.y + a.h, [0, 0, 0]);
}

// A capture is "blank" when every sampled pixel is the same colour (an
// undrawn WebGL canvas reads back as one flat colour, usually transparent).
export function isBlank(px: Uint8ClampedArray): boolean {
  if (px.length < 4) return true;
  const [r, g, b, a] = [px[0], px[1], px[2], px[3]];
  for (let i = 4; i < px.length; i += 4) {
    if (px[i] !== r || px[i + 1] !== g || px[i + 2] !== b || px[i + 3] !== a) return false;
  }
  return true;
}
