import { describe, expect, it } from "vitest";
import { classifyFault } from "../src/routing/faults.js";

describe("classifyFault", () => {
  it("tells high demand, dropped connections, limits and bad requests apart", () => {
    expect(classifyFault({ kind: "overloaded", detail: "This model is currently experiencing high demand." })).toBe("demand");
    expect(classifyFault("HTTP 503 Service Unavailable")).toBe("demand");
    expect(classifyFault({ kind: "network", detail: "fetch failed" })).toBe("unreachable");
    expect(classifyFault("connect ECONNREFUSED 127.0.0.1:1234")).toBe("unreachable");
    expect(classifyFault("Quota exceeded")).toBe("credit");
    expect(classifyFault("HTTP 429 Too Many Requests")).toBe("rate");
    expect(classifyFault("Invalid request: bad tool schema")).toBeNull();
  });
});
