/**
 * Whether the app can reach the harness server well enough to work.
 *
 * A local server makes "offline" mean "the server is not answering", which is the
 * same thing to the user. A probe that takes longer than SLOW_MS is reported as
 * slow instead of leaving the UI guessing; a failed probe is an error. The browser's
 * own online/offline events wake the probe up immediately, and a slow poll keeps it
 * honest when the connection degrades silently.
 */
import { useEffect, useState } from "react";
import { api } from "./api";

export type NetworkState = "ok" | "slow" | "offline";

/** A probe slower than this is worth telling the user about (they will feel the lag). */
const SLOW_MS = 2_500;
/** A probe that has not answered by now is treated as a failure rather than a wait. */
const TIMEOUT_MS = 8_000;
const POLL_MS = 20_000;

function probe(): Promise<NetworkState> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return Promise.resolve("offline");
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<NetworkState>((resolve) => {
    timer = setTimeout(() => resolve("offline"), TIMEOUT_MS);
  });
  const check = api
    .health()
    .then((): NetworkState => (Date.now() - started > SLOW_MS ? "slow" : "ok"))
    .catch((): NetworkState => "offline");
  return Promise.race([check, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** The current connection health, refreshed by events and a slow poll. */
export function useNetworkState(): NetworkState {
  const [state, setState] = useState<NetworkState>("ok");

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = (): void => {
      void probe().then((next) => {
        if (live) setState(next);
      });
    };
    const wake = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      run();
      schedule();
    };
    const schedule = (): void => {
      if (!live) return;
      timer = setTimeout(() => {
        run();
        schedule();
      }, POLL_MS);
    };

    run();
    schedule();
    window.addEventListener("online", wake);
    window.addEventListener("offline", wake);
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", wake);
    };
  }, []);

  return state;
}
