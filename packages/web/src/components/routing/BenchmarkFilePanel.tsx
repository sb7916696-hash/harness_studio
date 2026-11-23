/** Routing → Benchmarks: the benchmark-file import and "forget measured numbers" from the old screen. */
import { errorText } from "../../store/app";
import { api } from "../../lib/api";
import { BUTTON } from "./shared";

export function BenchmarkFilePanel({ onImported, onReset, onToast }: { onImported: () => void; onReset: () => void; onToast: (text: string, tone: "info" | "error") => void }) {
  return (
    <section className="flex flex-col gap-1" data-testid="router-benchmarks">
      <h3 className="text-[12px] text-fg">Scores</h3>
      <p className="text-[11px] leading-4 text-faint">
        Each score blends your benchmark file (each entry with its source and date) with what UNIVERSAL-HARNESS measures here:
        speed in tokens a second, and how often requests go through. Measured numbers count for more as they pile up.
        A model with neither is a neutral 50. Numbers you type on a model win over both.
      </p>
      <div className="flex gap-1">
        <label className={BUTTON + " inline-flex cursor-pointer items-center"}>
          Import benchmarks…
          <input
            type="file"
            accept=".json,application/json"
            className="hidden"
            data-testid="router-import-benchmarks"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file === undefined) return;
              void file.text()
                .then((text) => api.importBenchmarks(JSON.parse(text)))
                .then((res) => {
                  onToast(res.text, "info");
                  onImported();
                })
                .catch((err: unknown) => onToast(errorText(err), "error"));
            }}
          />
        </label>
        <button type="button" className={BUTTON} onClick={onReset}>Forget measured numbers</button>
      </div>
    </section>
  );
}
