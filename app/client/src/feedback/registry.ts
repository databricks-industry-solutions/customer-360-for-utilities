import { useEffect, useRef } from "react";

// What the feedback capture can ask other components for, without importing
// them: the live map (its WebGL canvas can only be read inside a render
// event) and context for the submission's app_context. Components register on
// mount and unregister on unmount.

export interface MapCapture {
  canvas: HTMLCanvasElement;
  // A PNG data URL of the map's current frame, read inside a render event
  // (the canvas has no preserveDrawingBuffer), or null if it didn't draw.
  snapshot(): Promise<string | null>;
}

let mapCapture: MapCapture | null = null;
const contexts = new Map<string, () => Record<string, unknown>>();

export function registerMapCapture(c: MapCapture): () => void {
  mapCapture = c;
  return () => { if (mapCapture === c) mapCapture = null; };
}
export function currentMapCapture(): MapCapture | null {
  return mapCapture;
}

export function registerFeedbackContext(key: string, get: () => Record<string, unknown>): () => void {
  contexts.set(key, get);
  return () => { if (contexts.get(key) === get) contexts.delete(key); };
}
export function collectFeedbackContext(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, get] of contexts) {
    try { out[k] = get(); } catch { /* a broken provider must not block feedback */ }
  }
  return out;
}

// Hook form: publishes the latest `value` under `key` while mounted.
export function useFeedbackContext(key: string, value: Record<string, unknown>): void {
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => registerFeedbackContext(key, () => latest.current), [key]);
}
