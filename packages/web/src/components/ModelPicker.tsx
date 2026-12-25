/**
 * Provider/model picker (Ctrl+M). Grouped by provider, searchable, shows
 * capability glyphs and `$ / 1M` pricing when the catalog publishes it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { displayPath, formatTokens } from "../lib/format";
import { fuzzyFilter } from "../lib/fuzzy";
import { api } from "../lib/api";
import { askConfirm } from "../lib/confirm";
import { errorText, useApp } from "../store/app";
import { useSession } from "../store/session";
import { Icon } from "./icons";
import { Badge, Skeleton } from "./primitives";

/** Free models are labelled by the adapters as `"<name> (free)"`. */
function isFreeModel(model: { displayName?: string }): boolean {
  return /\(free\)\s*$/i.test(model.displayName ?? "");
}

/** The router, then providers that work now, then those that failed or are not running, then those without a key. */
function place(provider: { id: string; status: string }): number {
  return provider.id === "router" ? 0 : provider.status === "connected" ? 1 : provider.status === "unconfigured" ? 3 : 2;
}

export function ModelPicker() {
  const open = useApp((s) => s.modelPickerOpen);
  const setOpen = useApp((s) => s.setModelPickerOpen);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const setAppUseOpen = useApp((s) => s.setAppUseOpen);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const providersLoading = useApp((s) => s.providersLoading);
  const workspace = useApp((s) => s.workspace);
  const detail = useSession((s) => s.detail);
  const setModel = useSession((s) => s.setModel);
  const toastNow = useApp((s) => s.toastNow);
  const [query, setQuery] = useState("");
  const [freeOnly, setFreeOnly] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);

  // Asked again on every open: a list that failed once, or a key added since, shows up here.
  useEffect(() => {
    if (open) void refreshProviders();
  }, [open, refreshProviders]);

  /** An agent that edits files by itself is used only after the user has said so, asked here once. */
  const choose = async (providerId: string, model: { id: string; displayName?: string; needsDirectAccess?: string }): Promise<void> => {
    setOpen(false);
    if (model.needsDirectAccess !== undefined) {
      const allowed = await askConfirm({
        title: "Let " + (model.displayName ?? model.id) + " edit files itself?",
        message: "This agent has no way to only answer: it changes files with its own tools. Harness-Studio saves a copy first and shows you every change after, but cannot stop it in the middle of a task.",
        confirmLabel: "Allow",
      });
      if (!allowed) return;
      try {
        await api.saveRouter({ directAccess: { agentId: model.needsDirectAccess, allowed: true } });
      } catch (e) {
        toastNow(errorText(e), "error");
        return;
      }
    }
    await setModel(providerId, model.id);
  };

  // Escape closes it wherever focus is, not only in the search box.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const timer = window.setTimeout(() => input.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  const groups = useMemo(() => {
    return providers
      .map((provider) => {
        const matched = query.trim() === ""
          ? provider.models
          : fuzzyFilter(
              provider.models,
              query,
              (model) =>
                provider.displayName + " " + provider.id + " " + model.id + " " + (model.displayName ?? ""),
            ).map((entry) => entry.item);
        // `name/*` only means "no models yet": it shows in Settings, not as something to pick.
        const real = matched.filter((m) => !m.id.endsWith("/*"));
        const models = [...(freeOnly ? real.filter(isFreeModel) : real)].sort(
          (a, b) => Number(isFreeModel(b)) - Number(isFreeModel(a)),
        );
        return { provider, models };
      })
      .filter((group) => group.models.length > 0)
      // The router first, then what works now; providers without a key come last.
      .sort((a, b) => place(a.provider) - place(b.provider));
  }, [providers, query, freeOnly]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex items-start justify-center bg-[var(--hs-overlay)] pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
      data-testid="model-picker"
      role="dialog"
      aria-modal="true"
      aria-label="Choose provider and model"
    >
      <div className="flex max-h-[70vh] w-[540px] flex-col overflow-hidden rounded-md border border-line-strong bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-2 py-1.5">
          <Icon name="sparkle" size={13} />
          <input
            ref={input}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setOpen(false);
              }
            }}
            placeholder="Search providers and models…"
            className="h-6 flex-1 bg-transparent font-mono text-[12px] text-fg outline-none placeholder:text-faint"
            data-testid="model-search"
          />
          <button
            type="button"
            role="switch"
            aria-checked={freeOnly}
            onClick={() => setFreeOnly(!freeOnly)}
            className={
              "h-5 rounded-sm border px-1.5 font-mono text-[10px] " +
              (freeOnly
                ? "border-ok/50 bg-ok/10 text-ok"
                : "border-line text-faint hover:border-line-strong hover:text-fg")
            }
            title="Show only zero-cost models (works without account credits)"
            data-testid="model-free-only"
          >
            free only
          </button>
          <span className="font-mono text-[10px] text-faint">Esc</span>
        </div>

        <div className="hs-scroll min-h-0 flex-1 overflow-y-auto p-1">
          {!providersLoaded && (
            <div className="px-2 py-3">
              <Skeleton label="Reading each provider's models…" rows={6} testId="model-skeleton" />
            </div>
          )}
          {providersLoaded && providersLoading && (
            <div className="animate-pulse px-1.5 py-0.5 font-mono text-[10px] text-faint motion-reduce:animate-none" role="status" data-testid="model-refreshing">Checking for new models…</div>
          )}
          {providersLoaded && groups.length === 0 && (
            <div className="px-2 py-4 text-center text-[12px] text-faint">No models match.</div>
          )}
          {groups.map(({ provider, models }) => (
            <section key={provider.id} className="mb-1">
              <div className="flex items-center gap-1.5 px-1.5 py-1">
                <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
                  {provider.displayName}
                </span>
                <Badge
                  tone={
                    provider.status === "connected"
                      ? "ok"
                      : provider.status === "error"
                        ? "danger"
                        : provider.status === "offline"
                          ? "neutral"
                          : "warn"
                  }
                >
                  {provider.status === "unconfigured" ? "no key" : provider.status === "offline" ? "not running" : provider.status}
                </Badge>
                {provider.id === "router" ? (
                  <button
                    type="button"
                    className="ml-auto h-5 rounded-sm border border-line px-1.5 text-[10px] text-muted hover:border-line-strong hover:text-fg"
                    onClick={() => { setOpen(false); setAppUseOpen(true); }}
                    title="Claude Code, Claude, ChatGPT and every other AI app on this computer: switch on the ones it may use"
                    data-testid="router-choose-apps"
                  >
                    Choose apps
                  </button>
                ) : <span className="ml-auto font-mono text-[10px] text-faint">{provider.id}</span>}
              </div>
              <ul className="flex flex-col gap-0.5">
                {models.map((model) => {
                  const active = detail?.providerId === provider.id && detail.modelId === model.id;
                  return (
                    <li key={model.id}>
                      <button
                        type="button"
                        onClick={() => void choose(provider.id, model)}
                        data-testid={"model-option-" + provider.id + "-" + model.id}
                        data-active={active ? "true" : "false"}
                        className={
                          "flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left " +
                          (active ? "bg-surface-3" : "hover:bg-surface-2")
                        }
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-[12px] text-fg">
                            {model.displayName ?? model.id}
                          </span>
                          {provider.id === "router" ? (
                            <span className="block truncate text-[10px] text-faint">
                              {model.id === "auto" ? "Picks the best model for each prompt and moves on when one fails" : model.note !== undefined ? "Only this app answers. " + model.note : "Only this app answers"}
                            </span>
                          ) : model.displayName !== undefined && (
                            <span className="block truncate font-mono text-[10px] text-faint">
                              {model.id}
                            </span>
                          )}
                          <span className="flex items-center gap-2 font-mono text-[10px] text-faint">
                            {provider.id !== "router" && model.contextWindow > 0 && (
                              <span>{formatTokens(model.contextWindow)} ctx</span>
                            )}
                            {model.maxOutputTokens > 0 && (
                              <span>{formatTokens(model.maxOutputTokens)} out</span>
                            )}
                            {model.inputCostPerMTok !== undefined && (
                              <span>
                                ${model.inputCostPerMTok}
                                {model.outputCostPerMTok !== undefined
                                  ? " / $" + model.outputCostPerMTok
                                  : ""}{" "}
                                per 1M
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="flex items-center gap-1 text-faint">
                          {model.supportsTools === true && <Icon name="code" size={11} aria-label="tools" />}
                          {model.supportsVision === true && (
                            <Icon name="globe" size={11} aria-label="vision" />
                          )}
                          {model.supportsThinking === true && (
                            <Icon name="brain" size={11} aria-label="thinking" />
                          )}
                        </span>
                        {active && (
                          <span className="text-ok">
                            <Icon name="check" size={12} />
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>

        <div className="flex items-center gap-2 border-t border-line px-2 py-1 font-mono text-[10px] text-faint">
          <Icon name="folder" size={10} />
          <span className="truncate">{displayPath(workspace?.path ?? "", null)}</span>
          <span className="ml-auto">pricing is per 1M tokens</span>
        </div>
      </div>
    </div>
  );
}
