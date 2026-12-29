/** Routing → Apps: what is in the way of the apps on this computer and what to do about each, with one button that copies it all. */
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { BlockerView } from "../../lib/routing-types";
import { errorText } from "../../store/app";
import { CopyButton } from "../CopyBox";
import { Skeleton } from "../primitives";

const LOOK_MS = 4000;
const KIND: Record<BlockerView["kind"], string> = { computer: "", cli: "command line", window: "desktop app" };

/** The fix, and the app's own words one click away. */
export function BlockerText({ blocker }: { blocker: BlockerView }) {
  return (
    <>
      <div className="mt-0.5 break-words text-[11px] leading-4 text-fg">What to do: {blocker.fix}</div>
      {blocker.said !== undefined && (
        <details className="mt-0.5 text-[10px] text-faint">
          <summary className="cursor-pointer">Exact message</summary>
          <div className="mt-0.5 break-words font-mono">{blocker.said}</div>
        </details>
      )}
    </>
  );
}

export function BlockersPanel() {
  const [list, setList] = useState<{ blockers: BlockerView[]; report: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useCallback(() => void api.blockers().then((r) => { setList(r); setFailure(null); }).catch((e: unknown) => setFailure(errorText(e))), []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, LOOK_MS);
    return () => window.clearInterval(timer);
  }, [load]);
  return (
    <section className="flex flex-col gap-1" data-testid="blockers-panel" data-count={list?.blockers.length ?? ""}>
      <div className="flex items-center gap-2">
        <h3 className="text-[12px] text-fg">What is blocking</h3>
        {list !== null && list.blockers.length > 0 && <CopyButton text={list.report} label="Copy report" className="ml-auto" />}
      </div>
      {list === null ? <Skeleton label="Checking what is in the way…" rows={2} testId="blockers-skeleton" error={failure} onRetry={load} />
        : list.blockers.length === 0 ? <div className="text-[11px] text-muted" data-testid="blockers-none">Nothing is blocking your apps.</div>
          : (
            <ul className="flex flex-col gap-1">
              {list.blockers.map((b) => (
                <li key={b.kind + b.app + b.code} className="rounded-sm border border-line px-1.5 py-1" data-testid={"blocker-" + b.kind + "-" + b.app} data-code={b.code}>
                  <div className="text-[12px] text-fg">{b.name}{KIND[b.kind] !== "" && <span className="text-[10px] text-faint"> {KIND[b.kind]}</span>}</div>
                  <div className="break-words text-[11px] leading-4 text-muted">{b.what}</div>
                  <BlockerText blocker={b} />
                </li>
              ))}
            </ul>
          )}
    </section>
  );
}
