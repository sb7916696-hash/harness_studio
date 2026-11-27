/**
 * Settings → Routing: how UNIVERSAL-HARNESS decides where each prompt goes. The primary brain is the routing model hosted by OpenClaw; the
 * CLI and desktop AI apps on this computer are the workers. This replaces the old single-page "Universal Router" screen; every
 * control it had is still here, split by purpose.
 */
import { useState } from "react";
import { api } from "../../lib/api";
import { Skeleton } from "../primitives";
import { errorText, useApp } from "../../store/app";
import { AppsTab, ModelsTab } from "./AppsTab";
import { AutopilotTab } from "./AutopilotTab";
import { BenchmarksTab } from "./BenchmarksTab";
import { BrainTab } from "./BrainTab";
import { InventoryTab } from "./InventoryTab";
import { LiveTab } from "./LiveTab";
import { OutcomesTab } from "./OutcomesTab";
import { PerformanceTab } from "./PerformanceTab";
import { TasksTab } from "./TasksTab";
import { useRouterView } from "./shared";

const TABS = [
  { id: "live", label: "Live" },
  { id: "autopilot", label: "Autopilot" },
  { id: "apps", label: "Apps" },
  { id: "models", label: "Models" },
  { id: "inventory", label: "Inventory" },
  { id: "brain", label: "Brain" },
  { id: "tasks", label: "Tasks" },
  { id: "outcomes", label: "Outcomes" },
  { id: "performance", label: "Performance" },
  { id: "benchmarks", label: "Benchmarks" },
] as const;
type TabId = (typeof TABS)[number]["id"];

export function RoutingSection() {
  const toastNow = useApp((s) => s.toastNow);
  const [tab, setTab] = useState<TabId>("live");
  const [view, setView, load] = useRouterView(tab === "apps" ? 2000 : 15_000);

  return (
    <div className="flex flex-col gap-3" data-testid="routing-section">
      <div role="tablist" aria-label="Routing" className="flex flex-wrap gap-1 border-b border-line pb-1">
        {TABS.map((t) => (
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
