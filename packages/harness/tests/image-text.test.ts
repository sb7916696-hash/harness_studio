/** A model that cannot see gets the words of a picture, not the picture; one that can see, and the saved conversation, keep the real one. */
import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { hasImages, imagesAsText } from "../src/context/image-text.js";

const chat = (data64: string): CanonicalMessage[] => [
  { id: "1", role: "user", blocks: [{ kind: "text", text: "what is wrong here?" }, { kind: "image", mediaType: "image/png", data64 }] },
  { id: "2", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t", toolName: "Read", input: {} }] },
  { id: "3", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t", isError: false, content: [{ kind: "text", text: "Image file" }, { kind: "image", mediaType: "image/png", data64 }] }] },
];

describe("pictures for a model that cannot see", () => {
  it("replaces pictures in messages and tool results, looks once, and leaves the conversation as it was", async () => {
    const messages = chat("AAAA");
    let looks = 0;
    const read = async () => { looks++; return "Text in the picture: Save failed"; };
    const out = await imagesAsText(messages, read);
    await imagesAsText(messages, read);
    expect(looks).toBe(1);
    expect(hasImages(out)).toBe(false);
    expect(JSON.stringify(out).match(/Save failed/g)).toHaveLength(2);
    expect(hasImages(messages)).toBe(true);
  });

  it("says so when the picture cannot be read, and tries again the next time", async () => {
    const out = await imagesAsText(chat("BBBB"), async () => { throw new Error("no local vision model"); });
    expect(JSON.stringify(out)).toContain("could not be read: no local vision model");
    expect(JSON.stringify(await imagesAsText(chat("BBBB"), async () => "now it works"))).toContain("now it works");
  });

  it("leaves a picture in place when the receiver deals with it itself", async () => {
    expect(hasImages(await imagesAsText(chat("CCCC"), async () => null))).toBe(true);
  });
});
