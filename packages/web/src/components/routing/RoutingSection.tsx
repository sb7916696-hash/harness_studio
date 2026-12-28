/**
 * Settings → Routing: how Harness-Studio decides where each prompt goes. The primary brain is the routing model hosted by OpenClaw; the
 * CLI and desktop AI apps on this computer are the workers. This replaces the old single-page "Universal Router" screen; every
 * control it had is still here, split by purpose.
 */
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Skeleton } from "../primitives";
import { BrainKeyForm, EVERYTHING_TEXT } from "../RouterKeyDialog";
import { Icon } from "../icons";
import { errorText, useApp } from "../../store/app";
import { AppsTab, ModelsTab } from "./AppsTab";
import { AutopilotTab } from "./AutopilotTab";
import { BenchmarksTab } from "./BenchmarksTab";
import { BrainTab } from "./BrainTab";
import { InventoryTab } from "./InventoryTab";
import { LiveTab } from "./LiveTab";
import { OutcomesTab } from "./OutcomesTab";
import { PerformanceTab } from "./PerformanceTab";
import { RulesTab } from "./RulesTab";
import { TasksTab } from "./TasksTab";
import { useRouterView } from "./shared";

/** The first row is where things are set, the second what the router has recorded. */
const TABS = [
  { id: "live", label: "Live" },
  { id: "apps", label: "Apps" },
  { id: "models", label: "Models" },
  { id: "rules", label: "Rules" },
  { id: "brain", label: "Brain" },
  { id: "autopilot", label: "Autopilot" },
] as const;
const REPORTS = [
  { id: "tasks", label: "Tasks" },
  { id: "inventory", label: "Inventory" },
  { id: "outcomes", label: "Outcomes" },
  { id: "performance", label: "Performance" },
  { id: "benchmarks", label: "Benchmarks" },
] as const;
type TabId = (typeof TABS)[number]["id"] | (typeof REPORTS)[number]["id"];

/** For a computer that has its key already, but where things are still off. Gone once everything is on. */
function EverythingOn({ onChanged }: { onChanged: () => void }) {
  const toastNow = useApp((s) => s.toastNow);
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.everythingOn().then((v) => setOn(v.on), () => undefined);
  }, []);
  if (on !== false) return null;
  const turnOn = (): void => {
    setBusy(true);
    api
      .turnEverythingOn()
      .then((v) => {
        setOn(v.on);
        toastNow("Everything is on; your AI apps are being found and connected.", "info");
        onChanged();
      })
      .catch((e: unknown) => toastNow(errorText(e), "error"))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex items-start gap-3 rounded-md border border-line px-3 py-2" data-testid="everything-on">
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-fg">Some things are switched off</div>
        <p className="mt-0.5 text-[10.5px] leading-4 text-muted">{EVERYTHING_TEXT}</p>
      </div>
      <button type="button" disabled={busy} onClick={turnOn} className="h-7 shrink-0 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40" data-testid="everything-on-button">
        {busy ? "Turning on…" : "Turn everything on"}
      </button>
    </div>
  );
}

export function RoutingSection() {
  const toastNow = useApp((s) => s.toastNow);
  const routerLocked = useApp((s) => s.routerLocked);
  const [tab, setTab] = useState<TabId>("live");
  const [view, setView, load] = useRouterView(tab === "apps" ? 2000 : 15_000);

  // No brain key: nothing here is usable yet, so the key form is the whole page. This is not a
  // hint that can be dismissed — saving a working key is what unlocks every setting below.
  if (routerLocked) {
    return (
      <div className="flex flex-col gap-3" data-testid="routing-locked">
        <div className="flex items-start gap-2 rounded-md border border-accent/40 bg-accent/10 px-3 py-2">
          <Icon name="shield" size={14} className="mt-0.5 shrink-0 text-accent" />
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-fg">Routing is locked</div>
            <p className="mt-0.5 text-[11px] leading-4 text-muted">
              The Universal Router needs one model API key to think with. Paste it below: it is tested
              first, and only a key that answers unlocks the rest of these settings.
            </p>
          </div>
        </div>
        <BrainKeyForm compact onSaved={() => void load()} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="routing-section">
      <EverythingOn onChanged={() => void load()} />
      <div role="tablist" aria-label="Routing" className="flex flex-col gap-1 border-b border-line pb-1">
       {[TABS, REPORTS].map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-1">
        {i === 1 && <span className="px-2 text-[10px] text-faint">Reports</span>}
        {row.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={"h-6 rounded-sm px-2 text-[11px] " + (tab === t.id ? "bg-surface-3 text-fg" : "text-muted hover:text-fg")}
            data-testid={"routing-tab-" + t.id}
          >
            {t.label}
          </button>
        ))}
        </div>
       ))}
      </div>

      {tab === "live" && (
        <>
          <p className="text-[11px] leading-4 text-muted">
            Pick <span className="text-fg">Universal Router · Auto</span> as the model and each prompt goes to one of the AI apps on this
            computer. The router rates the prompt easy, medium or hard and sends it to the app that fits best. If that app hits a limit or
            fails, the same task goes to the next one.
          </p>
          <LiveTab />
        </>
      )}
      {tab === "apps" && view !== null && (
        <AppsTab
          view={view}
          onChanged={() => void load()}
          onScan={() => void api.scanDesktopApps().then(() => load()).catch((e: unknown) => toastNow(errorText(e), "error"))}
        />
      )}
      {tab === "models" && <ModelsTab />}
      {tab === "rules" && <RulesTab />}
      {tab === "inventory" && <InventoryTab />}
      {tab === "brain" && <BrainTab />}
      {tab === "autopilot" && <AutopilotTab />}
      {tab === "tasks" && <TasksTab />}
      {tab === "outcomes" && <OutcomesTab />}
      {tab === "performance" && <PerformanceTab />}
      {tab === "benchmarks" && (
        <BenchmarksTab
          onImported={() => void load()}
          onReset={() => void api.resetProfiles().then(setView).catch((e: unknown) => toastNow(errorText(e), "error"))}
        />
      )}
      {tab === "apps" && view === null && <Skeleton label="Reading the apps on this computer…" rows={5} testId="apps-skeleton" />}
    </div>
  );
}
