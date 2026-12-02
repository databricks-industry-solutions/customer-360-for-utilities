import { toCanvas } from "html-to-image";
import { isBlank } from "./annotate";
import { currentMapCapture } from "./registry";

// Screenshot of the current screen for Submit Feedback: the DOM via html-to-image, with the map's WebGL frame (read once inside
// a render event, so no preserveDrawingBuffer) placed where the canvas is.
//
// html-to-image would copy the map canvas with toDataURL outside a frame,
// which reads back blank. Instead, for the capture only, an <img> of the
// snapshot sits directly over the canvas (same parent, same box) and the
// canvas itself is filtered out; the map's controls and overlays stay on top
// in DOM order, as on screen.

export class CaptureError extends Error {}

// 1x keeps a full-screen PNG well under the 10 MiB upload limit.
const PIXEL_RATIO = 1;
// Elements that must never appear in the screenshot.
export const CAPTURE_IGNORE_ATTR = "data-feedback-ignore";

async function mapStandIn(): Promise<{ img: HTMLImageElement; canvas: HTMLCanvasElement; blank: boolean } | null> {
  const m = currentMapCapture();
  if (!m || !m.canvas.isConnected) return null;
  // The map stays mounted (hidden) under other views; nothing to composite then.
  if (typeof m.canvas.checkVisibility === "function" && !m.canvas.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null;
  const box = m.canvas.getBoundingClientRect();
  if (box.width < 1 || box.height < 1) return null;
  const url = await m.snapshot();
  if (!url) throw new CaptureError("The map didn't draw a frame. Wait for it to finish loading, then try again.");
  const img = new Image();
  img.src = url;
  await img.decode();
  // A frame of one flat colour usually means the map hadn't drawn yet. It can
  // also be real (open water, or the bug being reported), so the dialog warns
  // and offers a recapture instead of refusing.
  const probe = document.createElement("canvas");
  probe.width = 48; probe.height = 48;
  const pctx = probe.getContext("2d", { willReadFrequently: true });
  let blank = false;
  if (pctx) {
    pctx.drawImage(img, 0, 0, 48, 48);
    blank = isBlank(pctx.getImageData(0, 0, 48, 48).data);
  }
  const cs = getComputedStyle(m.canvas);
  Object.assign(img.style, {
    position: "absolute",
    left: `${m.canvas.offsetLeft}px`,
    top: `${m.canvas.offsetTop}px`,
    width: cs.width,
    height: cs.height,
    pointerEvents: "none",
  });
  m.canvas.insertAdjacentElement("afterend", img);
  return { img, canvas: m.canvas, blank };
}

export interface Capture { canvas: HTMLCanvasElement; mapBlank: boolean }

export async function captureScreen(): Promise<Capture> {
  const stand = await mapStandIn();
  const width = window.innerWidth;
  const height = window.innerHeight;
  const filter = (node: HTMLElement) =>
    node !== stand?.canvas && !(node instanceof Element && node.hasAttribute(CAPTURE_IGNORE_ATTR));
  const bg = getComputedStyle(document.body).backgroundColor || "#ffffff";
  try {
    const opts = { width, height, pixelRatio: PIXEL_RATIO, backgroundColor: bg, filter, cacheBust: false };
    try {
      return { canvas: await toCanvas(document.body, opts), mapBlank: Boolean(stand?.blank) };
    } catch {
      // Web-font embedding is the usual failure (a stylesheet it can't fetch);
      // the screenshot is still useful in the fallback font.
      return { canvas: await toCanvas(document.body, { ...opts, skipFonts: true }), mapBlank: Boolean(stand?.blank) };
    }
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    throw new CaptureError("Couldn't capture the screen. Try again; if it keeps failing, reload the page.");
  } finally {
    stand?.img.remove();
  }
}
