import { errorText, useApp } from "../store/app";
import { api } from "./api";

/**
 * Opens a page in the harness's own browser and shows the Browser panel.
 *
 * Sign-in pages and benchmark leaderboards stay in the app: no system browser
 * and no separate window. The agent's Browser tool drives the same browser.
 */
export function openInHarnessBrowser(url: string): void {
  const { setWorkPanel, toastNow } = useApp.getState();
  setWorkPanel("browser");
  void api
    .browserNavigate(url)
    .then(() => toastNow("Opened in the harness browser.", "info"))
    .catch((error: unknown) => toastNow(errorText(error), "error"));
}
