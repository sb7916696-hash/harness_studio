/**
 * Harness-Studio shell: rail · header · stream · inspector, with the composer
 * docked at the bottom and overlays for model/workspace/settings (master §11).
 */
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { SessionRail } from "../components/SessionRail";
import { Header } from "../components/Header";
import { SessionStream } from "../components/SessionStream";
import { Composer } from "../components/Composer";
import { Inspector } from "../components/Inspector";
import { ActivityBar } from "../components/ActivityBar";
import { ApprovalStack } from "../components/ApprovalStack";
import { ModelPicker } from "../components/ModelPicker";
import { SettingsDrawer } from "../components/SettingsDrawer";
import { TrustDialog } from "../components/TrustDialog";
import { WorkspaceDialog } from "../components/WorkspaceDialog";
import { Toast } from "../components/Toast";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { RouterKeyDialog } from "../components/RouterKeyDialog";
import { RouterLockNotice } from "../components/RouterLockNotice";
import { StatusLine } from "../components/FeatureSections";
import { ChatStatusLine } from "../components/ChatStatusLine";
import { Icon } from "../components/icons";
import { api } from "../lib/api";
import { actionFor, setShortcuts } from "../lib/keybindings";
import { commandRunning } from "../lib/parts";
import { useApp } from "../store/app";
import { useSession } from "../store/session";

const WorkPanel = lazy(() => import("../components/WorkPanel").then((m) => ({ default: m.WorkPanel })));

export function App() {
  const booted = useApp((s) => s.booted);
  const bootError = useApp((s) => s.bootError);
  const init = useApp((s) => s.init);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const railOpen = useApp((s) => s.railOpen);
  const sessions = useApp((s) => s.sessions);
  const [railHover, setRailHover] = useState(false);
  // The rail rests as a narrow strip and opens when the pointer comes over it; the chat takes the
  // freed width by itself (flex). With no sessions there is no rail at all.
  const [railCollapsed, setRailCollapsed] = useState(true);
  const inspectorOpen = useApp((s) => s.inspectorOpen);
  const newSession = useApp((s) => s.newSession);
  const toastNow = useApp((s) => s.toastNow);
  const mode = useSession((s) => s.detail?.mode);
  const workPanel = useApp((s) => s.workPanel);
  // Loaded on first open: the terminal library is the bulk of the bundle.
  const [workPanelUsed, setWorkPanelUsed] = useState(false);
  useEffect(() => {
    if (workPanel !== null) setWorkPanelUsed(true);
  }, [workPanel]);

  useEffect(() => {
    void init();
  }, [init]);

  // Turning Bypass on is confirmed once, in-app, with a toast that fades after five
  // seconds. No standing red banner remains in the transcript.
  const previousMode = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (mode === "bypass" && previousMode.current !== "bypass") {
      toastNow("Bypass permissions on — tool calls run without asking for this session.", "info");
    }
    previousMode.current = mode;
  }, [mode, toastNow]);

  useEffect(() => {
    if (activeSessionId === null) {
      useSession.getState().unload();
      return;
    }
    void useSession.getState().load(activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const session = useSession.getState();
      const action = actionFor(event, commandRunning(session.parts));
      if (action === null) return;
      event.preventDefault();
      const app = useApp.getState();
      switch (action) {
        case "newSession":
          void app.newSession();
          break;
        case "toggleRail":
          app.toggleRail();
          break;
        case "toggleInspector":
          app.toggleInspector();
          break;
        case "modelPicker":
          app.setModelPickerOpen(!app.modelPickerOpen);
          break;
        case "settings":
          app.setSettingsOpen(true);
          break;
        case "terminal":
          app.setWorkPanel(app.workPanel === "terminal" ? null : "terminal");
          break;
        case "backgroundCommand":
          void session.moveToBackground();
          break;
        case "sendNow":
          // In the composer, it handles this itself and takes the draft along.
          void session.sendQueuedNow();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    api
      .userSettings()
      .then((res) => setShortcuts(res.settings.keybindings))
      .catch(() => undefined); // the defaults stand in
  }, []);

  if (bootError !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Icon name="alert" size={20} />
        <div className="text-[13px] text-danger">The harness server is unreachable.</div>
        <div className="max-w-md font-mono text-[11px] text-faint">{bootError}</div>
        <button
          type="button"
          onClick={() => void init()}
          className="mt-1 rounded-sm border border-line bg-surface-2 px-2 py-1 text-[11px] text-muted hover:text-fg"
          data-testid="boot-retry"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!booted) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-7 bg-canvas" data-testid="boot-screen">
        <div aria-hidden className="hs-aurora" />
        <div className="hs-orbit relative" aria-hidden="true">
          <span className="hs-orbit-ring hs-orbit-ring-a" />
          <span className="hs-orbit-ring hs-orbit-ring-b" />
          <span className="hs-orbit-core" />
        </div>
        <div className="relative flex flex-col items-center gap-1.5">
          <div className="hs-wordmark hs-wordmark-bloom text-2xl leading-none">Harness-Studio</div>
          <div className="hs-dots font-mono text-[11px] text-faint">connecting to harness</div>
        </div>
      </div>
    );
  }

  const railWidth = railCollapsed ? 48 : 264;
  const showRail = sessions.length > 0;

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-canvas text-fg" data-testid="app-shell">
      {showRail && railOpen ? (
        <div className="flex shrink-0 max-[720px]:absolute max-[720px]:inset-y-0 max-[720px]:left-0 max-[720px]:z-30 max-[720px]:shadow-xl">
          <div
            className="flex h-full flex-col transition-all duration-200 border-r border-line bg-surface/95"
            style={{ width: railWidth }}
            onMouseEnter={() => setRailCollapsed(false)}
            onMouseLeave={() => setRailCollapsed(true)}
            data-testid="session-rail-wrapper"
          >
            <SessionRail collapsed={railCollapsed} />
          </div>
        </div>
      ) : showRail ? (
        <>
          {/* No collapse button: the rail is a pane that appears when the pointer comes to its edge. */}
          <div
            aria-hidden
            className="group fixed inset-y-0 left-0 z-30 w-2.5"
            onMouseEnter={() => setRailHover(true)}
            data-testid="rail-hotzone"
          />
          {railHover && (
            <div
              className="hs-slide-in absolute inset-y-0 left-0 z-30 flex shadow-2xl"
              onMouseLeave={() => setRailHover(false)}
              data-testid="rail-hover"
            >
              <div
                className="flex h-full flex-col transition-all duration-200 border-r border-line bg-surface/95"
                style={{ width: 264 }}
                data-testid="rail-hover-wrapper"
              >
                <SessionRail collapsed={false} />
              </div>
            </div>
          )}
        </>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Header />
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {activeSessionId === null ? (
              <div className="relative flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center" data-testid="no-session">
                <div aria-hidden className="hs-aurora" />
                <div className="hs-wordmark hs-wordmark-bloom relative text-[clamp(2rem,6vw,3.25rem)] leading-none">Harness-Studio</div>
                <p className="relative max-w-sm text-[12.5px] text-muted">
                  No session is open. Start one and ask for a change; it works in this folder and keeps every step you can undo.
                </p>
                <button
                  type="button"
                  onClick={() => void newSession()}
                  className="hs-lift relative inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-surface-2 px-3 text-[12px] text-fg hover:bg-surface-3"
                  data-testid="no-session-new"
                >
                  <Icon name="plus" size={13} />
                  New Session
                </button>
              </div>
            ) : (
              <>
                <SessionStream />
                <ApprovalStack />
                {mode === "bypass" && (
                  <div
                    role="alert"
                    data-testid="bypass-banner"
                    className="mx-3 mb-1 flex items-center gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-1.5 text-[11.5px] text-danger"
                  >
                    <Icon name="alert" size={13} className="shrink-0" />
                    <span>Bypass permissions is on — permission prompts are disabled for this session.</span>
                  </div>
                )}
                <ActivityBar />
                <StatusLine />
                <ChatStatusLine />
                <Composer />
              </>
            )}
          </main>
          {workPanelUsed && (
            <Suspense fallback={null}>
              <WorkPanel />
            </Suspense>
          )}
          {inspectorOpen && workPanel === null && (
            <div className="flex shrink-0 max-[720px]:absolute max-[720px]:inset-y-0 max-[720px]:right-0 max-[720px]:z-20 max-[720px]:shadow-xl">
              <Inspector />
            </div>
          )}
        </div>
      </div>

      <ModelPicker />
      <SettingsDrawer />
      <WorkspaceDialog />
      <TrustDialog />
      <ConfirmDialog />
      <RouterKeyDialog />
      <RouterLockNotice />
      <Toast />
    </div>
  );
}
