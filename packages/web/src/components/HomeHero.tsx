/**
 * The home screen: what a new, empty session shows instead of a blank transcript.
 * A giant quiet wordmark, the workspace it will work in, and the few things a
 * person usually wants next. Motion lives in `styles/index.css` and stops under
 * `prefers-reduced-motion`.
 */
import { basename } from "../lib/format";
import { useApp } from "../store/app";
import { ActivityGlyph } from "./ActivityGlyph";
import { Icon, type IconName } from "./icons";

interface QuickAction {
  key: string;
  label: string;
  hint: string;
  icon: IconName;
  run: () => void;
}

export function HomeHero() {
  const workspace = useApp((s) => s.workspace);
  const setWorkPanel = useApp((s) => s.setWorkPanel);
  const workPanel = useApp((s) => s.workPanel);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const setWorkspaceDialogOpen = useApp((s) => s.setWorkspaceDialogOpen);
  const setModelPickerOpen = useApp((s) => s.setModelPickerOpen);

  const actions: QuickAction[] = [
    {
      key: "browser",
      label: "Browser",
      hint: "open a page and pick an element",
      icon: "globe",
      run: () => setWorkPanel(workPanel === "browser" ? null : "browser"),
    },
    {
      key: "terminal",
      label: "Terminal",
      hint: "run it in the background",
      icon: "terminal",
      run: () => setWorkPanel(workPanel === "terminal" ? null : "terminal"),
    },
    {
      key: "model",
      label: "Model",
      hint: "provider and thinking",
      icon: "sparkle",
      run: () => setModelPickerOpen(true),
    },
    {
      key: "folder",
      label: "Folder",
      hint: "work somewhere else",
      icon: "folder",
      run: () => setWorkspaceDialogOpen(true),
    },
  ];

  return (
    <div className="hs-fade relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-6 py-8 text-center" data-testid="home-hero">
      <div aria-hidden className="hs-aurora" />
      <div className="relative flex flex-col items-center gap-3">
        <div className="hs-wordmark-wrap relative">
          <div aria-hidden className="hs-wordmark-halo" />
          <h1 className="hs-wordmark hs-wordmark-bloom relative text-[clamp(2.5rem,7.5vw,4.75rem)] leading-[0.95]">Harness-Studio</h1>
        </div>
      </div>

      <div className="relative mt-6 grid w-full max-w-[560px] grid-cols-2 gap-2">
        {actions.map((action) => (
          <button
            key={action.key}
            type="button"
            onClick={action.run}
            className="hs-lift group flex items-center gap-2.5 rounded-lg border border-line bg-surface/80 px-3 py-2 text-left hover:border-line-strong hover:bg-surface-2"
            data-testid={"home-action-" + action.key}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-surface-2 text-muted transition-colors group-hover:border-line-strong group-hover:text-fg">
              <Icon name={action.icon} size={13} />
            </span>
            <span className="min-w-0">
              <span className="block text-[12px] font-medium text-fg">{action.label}</span>
              <span className="block truncate text-[10.5px] text-faint">{action.hint}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="relative mt-6 flex items-center gap-1.5 font-mono text-[10.5px] text-faint">
        <Icon name="folder" size={11} />
        <span className="max-w-[420px] truncate" title={workspace?.path}>
          {workspace === null ? "…" : basename(workspace.path)}
        </span>
        {workspace?.gitBranch != null && (
          <span className="inline-flex items-center gap-0.5 text-muted">
            <Icon name="fork" size={10} />
            {workspace.gitBranch}
          </span>
        )}
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="ml-1 text-faint underline-offset-2 hover:text-fg hover:underline"
          data-testid="home-settings"
        >
          settings
        </button>
      </div>
    </div>
  );
}

/** Shown while the server creates a session: the work is happening, say so. */
export function PreparingSession() {
  return (
    <div className="hs-fade flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6" data-testid="preparing-session" role="status" aria-busy="true">
      <div className="flex items-center gap-2 text-muted">
        <span className="text-accent">
          <ActivityGlyph kind="thinking" size={16} />
        </span>
        <span className="hs-dots text-[13px]">Preparing session</span>
      </div>
      <div className="flex w-full max-w-[380px] flex-col gap-2" aria-hidden>
        {[0.9, 0.65, 0.78].map((width, index) => (
          <span
            key={index}
            className="hs-skeleton block h-2.5 rounded-full"
            style={{ width: width * 100 + "%" }}
          />
        ))}
      </div>
    </div>
  );
}
