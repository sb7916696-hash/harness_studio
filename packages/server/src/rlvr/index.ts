/**
 * RLVR side-channel: verifiable rewards, trajectory records, progress reports and training exports.
 * Read-only consumer of the outcome ledger and task store; not wired into the live path (see docs/engineering/live/rlvr.md).
 */
export * from "./rewards.js";
export * from "./trajectory.js";
export * from "./progress.js";
export * from "./groups.js";
