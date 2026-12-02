// MapLibre 6 builds its worker URL at runtime (new URL("./maplibre-gl-worker.mjs",
// import.meta.url)), which Vite can't follow, so the worker would never be copied
// into the build. Import it as an asset and hand MapLibre its URL instead.
// Imported for its side effect, before any <Map> mounts.
import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

setWorkerUrl(workerUrl);
