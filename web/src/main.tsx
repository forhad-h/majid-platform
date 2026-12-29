import "./maplibreWorker.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { AuthCallback } from "./AuthCallback.tsx";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {window.location.pathname === "/auth/callback" ? <AuthCallback /> : <App />}
  </StrictMode>,
);
