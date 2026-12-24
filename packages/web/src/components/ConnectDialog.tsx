/**
 * The step between Harness-Studio and a service it is about to be connected to: what the agent will be able to use, then
 * Authorize. The service's own page asks for the account and the permission (in the user's browser, where they are signed in);
 * this dialog waits for the answer. Services without such a page take an access token instead. Leaving halfway connects nothing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { ConnectTarget } from "../lib/connect-target";
import { errorText, useApp } from "../store/app";
import { Icon } from "./icons";

type Phase = "ask" | "token" | "working" | "waiting" | "done";
const POLL_MS = 1_500;
const PRIMARY = "h-8 rounded-md bg-accent px-3.5 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40";
const QUIET = "h-8 rounded-md border border-line bg-surface-2 px-3 text-[12px] text-muted hover:text-fg disabled:opacity-40";

function ConnectSteps({ target, onClose }: { target: ConnectTarget; onClose: () => void }) {
  const refreshMcp = useApp((s) => s.refreshMcp);
  const [phase, setPhase] = useState<Phase>(target.access === "token" ? "token" : "ask");
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [tools, setTools] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  /** This dialog put the service on the list, so leaving before it is connected takes it off again. */
  const mine = useRef(false);

  const finish = useCallback((toolCount: number): void => {
    mine.current = false;
    setTools(toolCount);
    setFailure(null);
    setPhase("done");
    void refreshMcp();
  }, [refreshMcp]);

  // The answer arrives at Harness-Studio from the service's page, not here: the state is asked for until it is there.
  useEffect(() => {
    if (phase !== "waiting") return;
    const timer = window.setInterval(() => {
      api.mcp().then(({ servers }) => {
        const server = servers.find((s) => s.name === target.id);
        if (server?.status === "connected") finish(server.tools.length);
        else if (server?.status === "error") {
          setFailure(server.error ?? "The service refused the connection.");
          setPhase("ask");
        }
      }, () => undefined);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [phase, target.id, finish]);

  const authorize = async (withToken?: string): Promise<void> => {
    setPhase("working");
    setFailure(null);
    try {
      if (target.url !== undefined) {
        if (target.added !== true) mine.current = true;
        await api.addConnector({ name: target.id, url: target.url, ...(target.transport !== undefined ? { transport: target.transport } : {}), ...(withToken !== undefined ? { token: withToken } : {}) });
      } else await api.restartMcp(target.id);
      const server = (await api.mcp()).servers.find((s) => s.name === target.id);
      if (server?.status === "connected") finish(server.tools.length);
      else if (server?.authUrl !== undefined) {
        setAuthUrl(server.authUrl);
        setPhase("waiting");
        // Blocked as a pop-up in some browsers; the link in the next step opens it then.
        const tab = window.open("", "_blank");
        if (tab !== null) {
          tab.opener = null;
          tab.location.href = server.authUrl;
        }
      } else {
        const detail = server?.error ?? "The service did not accept the connection.";
        setFailure(withToken !== undefined ? target.name + " did not accept this token. " + detail : detail);
        setPhase(target.url !== undefined && (withToken !== undefined || server?.status === "needs_auth" || /access token/i.test(detail)) ? "token" : "ask");
      }
    } catch (error) {
      setFailure(errorText(error));
      setPhase(withToken !== undefined ? "token" : "ask");
    }
  };

  const leave = (): void => {
    if (mine.current) void api.deleteMcp(target.id).catch(() => undefined).then(() => refreshMcp());
    onClose();
  };

  return (
    <div
      className="hs-fade fixed inset-0 z-[60] flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && phase !== "waiting" && phase !== "working") leave();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") leave();
      }}
      data-testid="connect-dialog"
      data-phase={phase}
      role="dialog"
      aria-modal="true"
      aria-labelledby="connect-title"
    >
      <div className="hs-scale-in w-full max-w-md rounded-xl border border-line-strong bg-surface shadow-2xl">
        <div className="flex items-start gap-2.5 px-4 pt-4">
          <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 text-[13px] font-semibold text-fg">
            {phase === "done" ? <Icon name="check" size={14} className="text-ok" /> : target.name.slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0">
            <h2 id="connect-title" className="text-[13.5px] font-semibold text-fg">
              {phase === "done" ? target.name + " is connected" : "Connect Harness-Studio to " + target.name}
            </h2>
            <div className="mt-1 text-[12px] leading-5 text-muted">
              {phase === "done" && <>The agent can now use {tools} {target.name} tool{tools === 1 ? "" : "s"}. Remove it at any time under Connectors.</>}
              {(phase === "ask" || phase === "working") && (
                <ul className="flex list-disc flex-col gap-1 pl-4">
                  {target.description !== undefined && target.description !== "" && <li>The agent will be able to use: {target.description.charAt(0).toLowerCase() + target.description.slice(1)}.</li>}
                  <li>{target.access === "open" ? "No account is needed." : "You sign in and choose what to allow on " + target.name + "'s own page. Harness-Studio never sees your password."}</li>
                  <li>In the normal mode the agent asks you before it uses it.</li>
                </ul>
              )}
              {phase === "waiting" && <>Sign in and press allow on the {target.name} page that opened in a new tab. This window goes on by itself when you are done.</>}
              {phase === "token" && (
                <>
                  {target.tokenHelp ?? target.name + " has no sign-in page for apps like this one. Create an access token in your " + target.name + " account and paste it here."}{" "}
                  It is kept encrypted on this computer.
                </>
              )}
            </div>
          </div>
        </div>

        {phase === "token" && (
          <div className="flex flex-col gap-2 px-4 pt-3">
            {target.tokenUrl !== undefined && (
              <a href={target.tokenUrl} target="_blank" rel="noopener noreferrer" className="self-start text-[12px] text-accent hover:underline" data-testid="connect-token-link">
                Create a token at {target.name}
              </a>
            )}
            <input
              type="password"
              autoFocus
              value={token}
              onChange={(event) => setToken(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && token.trim() !== "") void authorize(token.trim());
              }}
              placeholder="Access token"
              aria-label={target.name + " access token"}
              autoComplete="off"
              className="h-8 w-full rounded-md border border-line bg-surface-2 px-2 font-mono text-[12px] text-fg outline-none focus:border-accent"
              data-testid="connect-token"
            />
          </div>
        )}
        {phase === "waiting" && (
          <div className="flex items-center gap-2 px-4 pt-3 text-[12px] text-muted" role="status" data-testid="connect-waiting">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent motion-reduce:animate-none" aria-hidden />
            Waiting for {target.name}…
          </div>
        )}
        {failure !== null && <div className="break-words px-4 pt-3 text-[12px] leading-5 text-fg" role="alert" data-testid="connect-failure">{failure}</div>}

        <div className="mt-4 flex items-center gap-2 border-t border-line px-4 py-3">
          {phase === "ask" && target.url !== undefined && target.access !== "open" && (
            <button type="button" className="text-[11.5px] text-faint hover:text-fg" onClick={() => { setFailure(null); setPhase("token"); }} data-testid="connect-use-token">
              Use an access token
            </button>
          )}
          <span className="flex-1" />
          {phase !== "done" && <button type="button" className={QUIET} onClick={leave} data-testid="connect-cancel">Cancel</button>}
          {(phase === "ask" || phase === "working") && (
            <button type="button" autoFocus className={PRIMARY} disabled={phase === "working"} onClick={() => void authorize()} data-testid="connect-authorize">
              {phase === "working" ? "Connecting…" : target.access === "open" ? "Connect" : "Authorize"}
            </button>
          )}
          {phase === "token" && <button type="button" className={PRIMARY} disabled={token.trim() === ""} onClick={() => void authorize(token.trim())} data-testid="connect-token-save">Connect</button>}
          {phase === "waiting" && authUrl !== null && (
            <a href={authUrl} target="_blank" rel="noopener noreferrer" className={PRIMARY + " inline-flex items-center"} data-testid="connect-open-page">
              Open the page again
            </a>
          )}
          {phase === "done" && <button type="button" autoFocus className={PRIMARY} onClick={onClose} data-testid="connect-done">Done</button>}
        </div>
      </div>
    </div>
  );
}

export function ConnectDialog() {
  const target = useApp((s) => s.connecting);
  const setConnecting = useApp((s) => s.setConnecting);
  return target === null ? null : <ConnectSteps key={target.id} target={target} onClose={() => setConnecting(null)} />;
}
