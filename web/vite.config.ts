import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// The map reads settings from the repo's root .env, like the services do.
const envDir = "..";

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, envDir, ""), ...process.env };
  const apiTarget = env.QUERY_API_URL ?? `http://localhost:${env.QUERY_API_PORT ?? 8090}`;
  const port = Number(env.WEB_PORT ?? 5173);
  return {
    envDir,
    plugins: [react()],
    // MapLibre and deck.gl are large by nature; the warning adds nothing here.
    build: { chunkSizeWarningLimit: 1500 },
    // In dev and preview the browser calls /api on the map's own origin, and Vite
    // forwards it to the query API, so no CORS setup is needed.
    server: {
      port,
      proxy: { "/api": { target: apiTarget, rewrite: (p) => p.replace(/^\/api/, "") } },
    },
    preview: {
      port,
      proxy: { "/api": { target: apiTarget, rewrite: (p) => p.replace(/^\/api/, "") } },
    },
  };
});
