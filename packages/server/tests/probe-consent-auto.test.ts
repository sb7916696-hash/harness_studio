import { describe, expect, it } from "vitest";
import { ProbeConsent } from "../src/router/probe-consent.js";

describe("automatic connections", () => {
  it("allows every agent by itself when switched on, except a denied one", () => {
    const consent = new ProbeConsent(null, true);
    expect(consent.verdict("codex")).toEqual({ allowed: true, basis: "automatic" });
    consent.deny("codex");
    expect(consent.mayPrompt("codex")).toBe(false);
    consent.clear("codex");
    expect(consent.mayPrompt("codex")).toBe(true);
  });

  it("stays opt-in when switched off", () => {
    expect(new ProbeConsent(null).verdict("codex")).toEqual({ allowed: false, basis: "not-allowed" });
  });
});
