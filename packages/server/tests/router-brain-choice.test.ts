/** The routing brain's favourite application goes first only when the user named it or it ranks about as high as the best one. */
import { describe, expect, it } from "vitest";
import { mayPutFirst, type ModelCandidate } from "../src/router/models.js";

const app = (appId: string, label: string, score: number) => ({ kind: "desktop-text", key: appId + "/chat", label, tier: "balanced", level: "medium", score, why: "", appId, way: {} }) as unknown as ModelCandidate;
const queue = [app("opencode-desktop", "OpenCode (desktop) \u00b7 chat", 60), app("freebuff", "Freebuff \u00b7 chat", 55), app("workbuddy", "WorkBuddy AI \u00b7 chat", 30)];

describe("the brain's favourite", () => {
  it("counts when it ranks about as high as the best", () => expect(mayPutFirst(queue, "freebuff", "Build an app")).toBe(true));
  it("is left where it stands when it is slow or failing", () => expect(mayPutFirst(queue, "workbuddy", "Build an app")).toBe(false));
  it("goes first when the user named it", () => expect(mayPutFirst(queue, "workbuddy", "Use WorkBuddy AI to build an app")).toBe(true));
  it("is ignored when it is not there", () => expect(mayPutFirst(queue, "groq", "Build an app")).toBe(false));
});
