import fs from "node:fs";
import { it } from "vitest";
import { redactText, redactHtml } from "../src/browser/selection-payload.js";
it("x", () => {
  fs.writeFileSync("C:/Users/sb791/AppData/Local/Temp/p.txt", [redactText("/x?token=URLTOKEN123456&amp;page=2"), redactHtml('<a id="lnk" href="/x?token=URLTOKEN123456&amp;page=2">a link</a>')].join("\n"));
});
