/**
 * Security plan F8: the persisted consent (default off) and the help-derived approval options reach the router's gate. No process is started.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { approvalOptionsFromHelp, Connections, type Connection } from "../src/router/connect.js";
import { gateApproval } from "../src/router/approval-gate.js";
import { RouterSettings } from "../src/router/settings.js";

describe("F8: consent setting and help-derived approval options", () => {
  it("consentHighRiskApproval is off by default and survives a restart once the user turns it on", () => {
    let doc: Record<string, unknown> = {};
    const controller = { read: () => doc, replace: (_s: string, d: Record<string, unknown>) => (doc = d) } as unknown as ConstructorParameters<typeof RouterSettings>[0];
    const first = new RouterSettings(controller);
    expect(first.highRiskApprovalConsent).toBe(false);
    first.setHighRiskApprovalConsent(true);
    expect(new RouterSettings(controller).highRiskApprovalConsent).toBe(true);
  });

  it("flags read from help reach the gate, also after a restart; a saved file cannot add a flag", () => {
    const options = approvalOptionsFromHelp("Options:\n  --auto-approve   Approve tool use\n");
    expect(options.map((o) => [o.flag, o.risk])).toEqual([["--auto-approve", "medium"]]);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appr-")), "connections.json");
    const saved = { agentId: "auto-x", name: "x", agentVersion: "1", state: "connected", transport: null, way: null, handshakeOk: true, hasUsableQuota: true, answeredModel: null, note: "", tried: [], at: 0, approvalFlags: ["--auto-approve", "--made-up"] } as Connection;
    fs.writeFileSync(file, JSON.stringify({ version: 1, agents: { "auto-x": saved } }));
    const again = new Connections(file).approvalOptionsFor("auto-x");
    expect(again.map((o) => o.flag)).toEqual(["--auto-approve"]);
    const way = { transport: "CLI-HEADLESS" as const, args: [], inline: true, structured: false, actsItself: true };
    expect(gateApproval({ way, mayActDirectly: true, consentHighRisk: false, options: again }).allowed).toBe(false);
    expect(gateApproval({ way, mayActDirectly: true, consentHighRisk: true, options: again }).args).toEqual(["--auto-approve"]);
  });
});
