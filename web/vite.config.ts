import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// The map reads settings from the repo's root .env, like the services do.
const envDir = "..";

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, envDir, ""), ...process.env };
  const apiTarget = env.QUERY_API_URL ?? `http://localhost:${env.QUERY_API_PORT ?? 8090}`;
  const liveTarget = env.LIVE_GATEWAY_URL ?? `ws://localhost:${env.LIVE_GATEWAY_PORT ?? 8091}`;
  const proxy = {
    "/api": { target: apiTarget, rewrite: (p: string) => p.replace(/^\/api/, "") },
    "/live": { target: liveTarget, ws: true, rewrite: (p: string) => p.replace(/^\/live/, "/v1/live") },
  };
  const port = Number(env.WEB_PORT ?? 5173);
  return {
    envDir,
    plugins: [react()],
    // MapLibre and deck.gl are large by nature; the warning adds nothing here.
    build: { chunkSizeWarningLimit: 1500 },
    // In dev and preview the browser calls /api and /live on the map's own origin,
    // and Vite forwards them to the query API and the live gateway, so no CORS or
    // origin setup is needed.
    server: { port, proxy },
    preview: { port, proxy },
  };
});
