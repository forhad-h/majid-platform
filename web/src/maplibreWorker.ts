import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

// MapLibre 6 finds its worker next to its own module file. Vite pre-bundles and
// renames that file, so point MapLibre at the worker explicitly. Without this the
// worker fails to load and no GeoJSON or vector tiles draw.
setWorkerUrl(workerUrl);
