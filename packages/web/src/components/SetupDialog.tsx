/**
 * The first-start page. Nothing on the computer is scanned, connected or controlled before it is answered (server setup.ts), so each
 * thing Harness-Studio can do there is named with what it means, and is off until the user switches it on. The API key comes second and
 * can wait: the router's settings stay locked until there is one. Settings > General opens the permissions again.
 */
import { useEffect, useState } from "react";
import { api, type SetupChoices } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { BrainKeyForm } from "./RouterKeyDialog";
import { Icon, type IconName } from "./icons";

const NONE: SetupChoices = { findApps: false, connectApps: false, desktopApps: false, agentsEdit: false, screenControl: false };
const ALL: SetupChoices = { findApps: true, connectApps: true, desktopApps: true, agentsEdit: true, screenControl: true };

const ASKED: Array<{ key: keyof SetupChoices; icon: IconName; title: string; text: string; needs?: "findApps" }> = [
  { key: "findApps", icon: "search", title: "Find AI apps on this computer", text: "Looks through the installed programs for AI apps and coding agents and reads which models they offer. The list stays on this computer." },
  { key: "connectApps", icon: "plug", title: "Connect the apps it finds", text: "You choose which of them: each one you switch on gets a short test prompt, using your own account and quota there, and is then used for your work.", needs: "findApps" },
  { key: "desktopApps", icon: "square", title: "Use AI desktop apps through their windows", text: "Types prompts into apps such as ChatGPT or Gemini and reads the answers. It never uses terminals, browsers or other programs this way.", needs: "findApps" },
  { key: "agentsEdit", icon: "edit", title: "Let coding agents change files themselves", text: "Some agents (Crush and Freebuff, for example) only work this way and cannot be used without it. Harness-Studio saves a copy of the files first and shows you every change after.", needs: "findApps" },
  { key: "screenControl", icon: "target", title: "Let the agent use the screen, mouse and keyboard", text: "Only when a task needs it, and it asks before each kind of action. Pictures of the screen go to the model you use." },
];

export function Switch({ on, disabled, label, onChange, testId }: { on: boolean; disabled: boolean; label: string; onChange: (on: boolean) => void; testId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      data-testid={testId}
      className={
        "relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition-colors focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-40 " +
        (on ? "border-accent bg-accent" : "border-line-strong bg-surface-3")
      }
    >
      <span aria-hidden className={"absolute top-0.5 h-3.5 w-3.5 rounded-full transition-[left] motion-reduce:transition-none " + (on ? "left-[18px] bg-accent-fg" : "left-0.5 bg-muted")} />
    </button>
  );
}

export function SetupDialog() {
  const open = useApp((s) => s.setupOpen);
  const setOpen = useApp((s) => s.setSetupOpen);
  const toastNow = useApp((s) => s.toastNow);
  const [step, setStep] = useState<"permissions" | "key">("permissions");
  const [choices, setChoices] = useState<SetupChoices>(NONE);
  const [keyNow, setKeyNow] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open === null) return;
    setStep("permissions");
    setKeyNow(false);
    if (open === "review") void api.setup().then((v) => setChoices(v.choices)).catch((e: unknown) => toastNow(errorText(e), "error"));
    else setChoices(NONE);
  }, [open, toastNow]);

  if (open === null) return null;
  const first = open === "first";

  const save = (wanted: SetupChoices): void => {
    setBusy(true);
    api
      .answerSetup(wanted)
      .then(() => {
        if (first) setStep("key");
        else {
          setOpen(null);
          toastNow("Permissions saved", "info");
        }
      })
      .catch((e: unknown) => toastNow(errorText(e), "error"))
      .finally(() => setBusy(false));
  };
  const set = (key: keyof SetupChoices, on: boolean): void =>
    setChoices((c) => ({ ...c, [key]: on, ...(key === "findApps" && !on ? { connectApps: false, desktopApps: false, agentsEdit: false } : {}) }));

  // Some allowed and some not is a choice; nothing touched, or all allowed, is not.
  const picked = Object.values(choices).filter(Boolean).length;
  const someByHand = picked > 0 && picked < Object.keys(choices).length;

  const primary = "h-8 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40";
  const quiet = "h-8 rounded-md border border-line bg-surface-2 px-3 text-[12px] text-fg hover:border-line-strong disabled:opacity-40";

  return (
    <div
      className="hs-fade fixed inset-0 z-[70] flex items-center justify-center bg-[var(--hs-overlay)] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="setup-title"
      data-testid="setup-dialog"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !first) setOpen(null);
      }}
    >
      <div className="hs-scale-in hs-scroll max-h-full w-full max-w-xl overflow-y-auto rounded-xl border border-line-strong bg-surface shadow-2xl">
        <div className="px-5 pt-5">
          {first && <div className="text-[11px] text-faint">Step {step === "permissions" ? 1 : 2} of 2</div>}
          <h2 id="setup-title" className="mt-0.5 text-[16px] font-semibold text-fg">
            {step === "key" ? "Connect a model" : first ? "Welcome to Harness-Studio" : "Permissions"}
          </h2>
        </div>

        {step === "permissions" ? (
          <>
            <p className="px-5 pt-1 text-[12.5px] leading-5 text-muted">
              Choose what it may do on this computer. {first ? "Nothing below happens until you allow it, and you" : "You"} can change this at any time in Settings &gt; General.
            </p>
            <ul className="mt-3 flex flex-col border-y border-line">
              {ASKED.map((item) => {
                const off = item.needs !== undefined && !choices[item.needs];
                return (
                  <li key={item.key} className="flex items-start gap-3 border-b border-line/60 px-5 py-3 last:border-b-0">
                    <Icon name={item.icon} size={15} className="mt-0.5 shrink-0 text-accent" />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] text-fg">{item.title}</div>
                      <div className="mt-0.5 text-[11.5px] leading-[17px] text-muted">
                        {item.text}
                        {off ? " Needs “Find AI apps”." : ""}
                      </div>
                    </div>
                    <Switch on={choices[item.key]} disabled={busy || off} label={item.title} onChange={(on) => set(item.key, on)} testId={"setup-" + item.key} />
                  </li>
                );
              })}
            </ul>
            <p className="px-5 pt-3 text-[11.5px] leading-[17px] text-faint">
              Files and commands: the agent works in the folder you open and asks before it changes a file or runs a command, unless you pick another mode. It needs no
              administrator rights and no firewall change, because this page can only be reached from this computer.
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4">
              {first ? (
                <>
                  <button type="button" className={quiet} disabled={busy} onClick={() => save(choices)} data-testid="setup-save">
                    Continue with my choices
                  </button>
                  <button type="button" className={primary} disabled={busy} onClick={() => save(ALL)} data-testid="setup-allow-all">
                    Allow all and continue
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className={quiet} disabled={busy} onClick={() => setOpen(null)} data-testid="setup-cancel">
                    Cancel
                  </button>
                  <button type="button" className={primary} disabled={busy} onClick={() => save(choices)} data-testid="setup-save">
                    Save
                  </button>
                </>
              )}
            </div>
          </>
        ) : (
          <div className="px-5 pb-5 pt-1">
            <p className="text-[12.5px] leading-5 text-muted">
              The Universal Router picks the best model for each prompt. It needs one API key, from any provider. The key is kept in your system&apos;s own credential
              store, never in a settings file.
            </p>
            {keyNow ? (
              <div className="mt-4">
                <BrainKeyForm onSaved={() => setOpen(null)} offerEverything={!someByHand} />
              </div>
            ) : (
              <p className="mt-2 text-[11.5px] leading-[17px] text-faint">Without a key the router and its settings stay locked. You can add one later in Settings &gt; Routing.</p>
            )}
            <div className="mt-4 flex items-center justify-end gap-2">
              <button type="button" className={quiet} onClick={() => setOpen(null)} data-testid="setup-key-later">
                Later
              </button>
              {!keyNow && (
                <button type="button" className={primary} onClick={() => setKeyNow(true)} data-testid="setup-key-now">
                  Connect now
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Settings > General: the way back to the permissions. */
export function PermissionsField() {
  const setOpen = useApp((s) => s.setSetupOpen);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  return (
    <div className="flex items-center justify-between gap-2" data-testid="permissions-field">
      <span className="text-[12px] text-muted">What Harness-Studio may do on this computer</span>
      <button
        type="button"
        className="h-6 rounded-sm border border-line px-2 text-[11px] text-muted hover:text-fg"
        onClick={() => {
          setSettingsOpen(false);
          setOpen("review");
        }}
        data-testid="permissions-open"
      >
        Permissions
      </button>
    </div>
  );
}
