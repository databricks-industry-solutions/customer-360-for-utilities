import type { Map as MaplibreMap } from "maplibre-gl";
import type { MapCapture } from "../feedback/registry";

// Submit Feedback's view of the map. The canvas has no preserveDrawingBuffer,
// so its pixels are only readable inside a frame. Deck draws interleaved,
// inside MapLibre's frame, so one read gets the basemap and every layer.
export function mapCanvasCapture(map: MaplibreMap): MapCapture {
  return {
    canvas: map.getCanvas(),
    snapshot: () => new Promise<string | null>((resolve) => {
      const onRender = () => {
        clearTimeout(timer);
        try { resolve(map.getCanvas().toDataURL("image/png")); } catch { resolve(null); }
      };
      const timer = setTimeout(() => { map.off("render", onRender); resolve(null); }, 2000);
      map.once("render", onRender);
      map.triggerRepaint();
    }),
  };
}
