# web: the live map

The operator map (React 18, MapLibre GL, deck.gl), from roadmap plans 02 and 03. It
shows the latest position of every asset in view, receives new fixes over WebSocket
as they arrive, and moves aircraft smoothly between fixes along their heading. If
the live gateway can't be reached it polls the query API every 5 seconds and keeps
trying to reconnect; the status line says which it is doing.

```bash
make up && make dev-writer      # the slice (see the root README)
make dev-position-cache         # Redis position cache
make dev-adapter-sim            # or dev-adapter for live OpenSky
make dev-query-api              # read API on :8090 (first load and fallback)
make dev-live-gateway           # WebSocket push on :8091
make dev-web                    # the map on http://localhost:5173
```

Click an aircraft for its callsign, altitude, speed, heading and the age of its last
fix. Callsigns show on the map from zoom 7.5.

Settings come from the root `.env` (see `.env.example`): `VITE_MAP_STYLE_URL` (any
MapLibre style; an offline grid is used if it can't load), `VITE_LIVE` (`false`
polls instead of push), `VITE_POLL_MS`, `VITE_MAX_AGE_SECONDS` and the initial view.
`make build-web` builds a static site into `web/dist`; it calls the API at `/api` and
the gateway at `/live` unless `VITE_QUERY_API_BASE` and `VITE_LIVE_URL` say otherwise.

`make e2e-map` opens the running map in headless Chromium, picks an aircraft and
checks that it moves, sends a new fix and times its arrival in two windows, and
checks the polling fallback (needs `npx playwright install chromium` once).
