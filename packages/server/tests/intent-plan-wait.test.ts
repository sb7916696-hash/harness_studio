/** Seen live: an agent answered a build request with a plan and "click Proceed"; that is not a done step. */
import { describe, expect, it } from "vitest";
import { intentOnlyReason } from "../src/router/intent-guard.js";

describe("a plan waiting for the user", () => {
  it("is a failed step", () => {
    const live = 'The plan is ready for review. Here is a quick summary of what is proposed: 4 new files. Please review the plan above and click **Proceed** (or say "looks good") to have me write all four files.';
    expect(intentOnlyReason(live)).toContain("approval of a plan");
    expect(intentOnlyReason("ES modules need an HTTP origin to work. After the files are written, run a server. **Approve the plan to proceed with writing the files.**")).toContain("approval of a plan");
    expect(intentOnlyReason("Review this plan and say \"go ahead\" when you want the files.")).toContain("approval of a plan");
  });

  it("leaves a real answer about plans alone", () => {
    expect(intentOnlyReason("Here is the pricing plan table you asked for: Free, Pro and Team, each listed with its limits.")).toBeNull();
    expect(intentOnlyReason("Done. I created index.html and style.css, and the tests pass.")).toBeNull();
  });
});
