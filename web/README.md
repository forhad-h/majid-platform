# web: the live map

The operator map (React 18, MapLibre GL, deck.gl), from roadmap plan 02. It shows
the latest position of every asset in view, refreshes every 5 seconds, and moves
aircraft smoothly between refreshes along their heading.

```bash
make up && make dev-writer      # the slice (see the root README)
make dev-adapter-sim            # or dev-adapter for live OpenSky
make dev-query-api              # read API on :8090
make dev-web                    # the map on http://localhost:5173
```

Click an aircraft for its callsign, altitude, speed, heading and the age of its last
fix. Callsigns show on the map from zoom 7.5.

Settings come from the root `.env` (see `.env.example`): `VITE_MAP_STYLE_URL` (any
MapLibre style; an offline grid is used if it can't load), `VITE_POLL_MS`,
`VITE_MAX_AGE_SECONDS` and the initial view. `make build-web` builds a static site
into `web/dist`; it calls the API at `/api` unless `VITE_QUERY_API_BASE` says
otherwise.

`make e2e-map` opens the running map in headless Chromium, picks an aircraft and
checks that it moves (needs `npx playwright install chromium` once).
