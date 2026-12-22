import React from "react";
import { createRoot } from "react-dom/client";
import katexCss from "katex/dist/katex.min.css?inline";
import "./style.css";
import { App } from "./App";
import { AuthProvider } from "./auth";

// The Android reader shell appends this token to the WebView user agent.
if (/\bLEMMAApp\//.test(navigator.userAgent)) {
  document.documentElement.dataset["lemmaShell"] = "android";
}

// Offline shell: register the service worker for the deployed app on secure
// origins (production HTTPS, or localhost for the built-app e2e suite).
if (
  import.meta.env.PROD &&
  "serviceWorker" in navigator &&
  (location.protocol === "https:" ||
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1")
) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/lemma-sw.js").catch((err: unknown) => {
      console.error("Service worker registration failed:", err);
    });
  });
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <>
      <style>{katexCss}</style>
      <AuthProvider>
        <App />
      </AuthProvider>
    </>
  </React.StrictMode>,
);
