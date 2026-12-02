// The basemap's on-map controls (docs/basemap-design.md):
//
// - A layer switcher (Streets / Terrain) under the zoom buttons. Terrain is
//   disabled when the manifest has no elevation archives; `layer` is the
//   layer drawn, which the caller derives from the saved choice.
// - A one-line notice when the basemap isn't available (the basemap_refresh
//   job hasn't run, or the app couldn't read the volume). The data layers draw
//   either way, over a plain background.
//
// Re-checks /api/basemap/manifest every RECHECK_MS while the basemap is
// missing (so the notice clears once the job has run) and for the first few
// minutes without terrain (it loads just after streets at boot); after that
// every SETTLED_MS, so a dropped terrain archive or a new elevation range
// reaches an open tab.
import { useEffect, useState } from "react";
import { MAP_LAYERS, type MapLayerId } from "./mapLayers";

const RECHECK_MS = 60_000;
const SETTLED_MS = 15 * 60_000;
const QUICK_TERRAIN_CHECKS = 5;

export type BasemapAvailability = { state: "checking" | "ok" | "missing"; terrain: boolean; elevation?: [number, number] };
type ManifestArchive = { elevation?: [number, number] };

// What /api/basemap/manifest says is available.
export function useBasemapAvailability(): BasemapAvailability {
  const [avail, setAvail] = useState<BasemapAvailability>({ state: "checking", terrain: false });
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    const check = () => {
      checks++;
      fetch("/api/basemap/manifest", { signal: ctl.signal })
        .then(async (r) => (r.ok ? ((await r.json()) as { archives?: Record<string, ManifestArchive | undefined> }) : null))
        .catch(() => null)
        .then((m) => {
          if (ctl.signal.aborted) return;
          const terrain = m?.archives?.["terrain-region"];
          setAvail({ state: m ? "ok" : "missing", terrain: Boolean(terrain), elevation: terrain?.elevation });
          const quick = !m || (!terrain && checks < QUICK_TERRAIN_CHECKS);
          timer = setTimeout(check, quick ? RECHECK_MS : SETTLED_MS);
        });
    };
    check();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, []);
  return avail;
}

export function BasemapControls({ avail, layer, onLayer }: { avail: BasemapAvailability; layer: MapLayerId; onLayer: (l: MapLayerId) => void }) {
  const enabled = (id: MapLayerId) => avail.state === "ok" && (id === "streets" || avail.terrain);
  return (
    <>
      <div className="map-basemap-switch" role="radiogroup" aria-label="Basemap">
        {MAP_LAYERS.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={layer === l.id}
            className={layer === l.id ? "active" : undefined}
            disabled={!enabled(l.id)}
            title={enabled(l.id) ? undefined : l.id === "terrain" && avail.state === "ok"
              ? "No elevation data yet: run the basemap_refresh job"
              : "Basemap unavailable"}
            onClick={() => onLayer(l.id)}
          >
            {l.label}
          </button>
        ))}
      </div>
      {avail.state === "missing" && (
        <div
          role="status"
          style={{
            position: "absolute", bottom: 28, left: "50%", transform: "translateX(-50%)", zIndex: 2,
            pointerEvents: "none", fontSize: 11, padding: "3px 10px", borderRadius: 10,
            background: "rgba(20,20,20,0.75)", color: "#bbb", whiteSpace: "nowrap",
          }}
        >
          Basemap unavailable: run the basemap_refresh job
        </div>
      )}
    </>
  );
}
