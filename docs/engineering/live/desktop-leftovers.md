# Desktop leftovers (work package B), 2026-11-25

Result classes: unit/mock (fake drivers, pure functions), local-fixture (temp install folders read with the real read-only fs deps). Nothing live was run: no window, process, port or setting was touched, and the gated real-desktop tests stayed off.

1. **Stale UIA test (DONE, not run).** `tests/desktop-uia.test.ts` used `edge.pids()`, which the fixture no longer has (it has `pid`, `dir`). A local `pidsOf(edge)` now asks the OS for the processes whose command line carries that window's own throwaway profile folder (2 s cache, falls back to the root pid). Still gated by `HARNESS_DESKTOP_REAL=1`; type-checks.
2. **Plan at first use (DONE, mock).** `HybridDesktopDriver.usePlanner(fn)`: at the first `listWindows` for a program with no order, the planner is asked once, the plan becomes that program's order (cached; failures and null keep the default order and are not retried; an order set earlier by the launcher is never replaced). `createDesktopManager` wires it from the scan's app list: static install-folder plan only (no driver call, so no recursion; no CDP port probing).
3. **One framework lookup (DONE, unit + local-fixture).** `router/desktop/knowledge.ts` `lookupFramework`. Precedence: registry seed (`desktop.framework` in app-registry.json, new optional field of `RegistryDesktop`) > cookbook `desktopSignatures`/`windowClasses`. A seed is first with score 20; evidence for the same framework adds to it, a different framework stays listed after it. `planForApp({ seed })` applies it and also returns `files` and `decidedBy`. No app-registry.json entry carries a seed yet (none was verified on a real install).
4. **Honest reasons (DONE, unit + local-fixture).** `router/desktop/unconnectable.ts` `classifyUnconnectable`: remote-desktop/VM viewer (program name or window class), DRM/anti-cheat (file names only, worded as "shows ... not tested live"), game engine, Java without the Access Bridge (absent vs not checked worded differently), Flutter without proven semantics. `explainUnconnectable` uses it first and writes "Not driven: ...", then falls back to the earlier folder-way sentence.
5. **Accessibility wake-up check (DONE, mock).** `router/desktop/a11y-wake.ts` `checkAccessibilityWake`; `HybridDesktopDriver.wakeCheck(window)`. Chromium-class UIA windows only; asks the window for its tree the way a screen reader does (existing `wakeAccessibility`), looks again up to 3 times, reports before/after node counts. Never relaunches, adds `--force-renderer-accessibility`, or changes a setting; DevTools windows and other classes are "not applicable". It is exported and tested but not yet called from the connect flow (`readyWindow` keeps its own single wake call).

Tests: `tests/desktop-leftovers.test.ts` (20), plus `desktop-hybrid-order` (5) and `desktop-scan` (6) re-run green; `tsc --noEmit -p packages/server` clean.

## Open
- No live proof of any of this on a real app (game, VM viewer, Java, Flutter, Chromium without a tree).
- DRM detection is by file name only; a protected window cannot be recognised without a live window (display-affinity check not implemented).
- Java Access Bridge is only checked as "DLL present"; whether it is enabled is not read. No JAB driver exists.
- The wake check is not wired into calibration; no registry entry sets `desktop.framework` yet.
- Planner at first use does not probe CDP ports (a running app with an open port is still found by the CDP driver itself).
