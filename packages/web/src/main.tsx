import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
import { ErrorBoundary } from "./components/FeatureSections";
import { UNAUTHORIZED_EVENT } from "./lib/api";
import "./styles/index.css";

// The page load is what hands the browser its API cookie. A tab left open across a
// server restart still sends the old token, so every call fails with "unauthorized"
// (a message that looks sent but isn't). Reload once to pick up the new cookie, and
// stop reloading if that doesn't fix it.
window.addEventListener(UNAUTHORIZED_EVENT, () => {
  const last = Number(window.sessionStorage.getItem("hs.authReloadAt") ?? "0");
  if (Date.now() - last < 10_000) return;
  window.sessionStorage.setItem("hs.authReloadAt", String(Date.now()));
  window.location.reload();
});

// Typed as a non-null assertion: #root is defined in index.html.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
