/** One picture as words, for a model without eyes: the local vision model (vlm-eyes.ts) reads it, nothing leaves the computer. */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mirageEyes, type VlmReading } from "./vlm-eyes.js";

const MOST_CHARS = 6_000;

export function readingAsText(reading: Pick<VlmReading, "lines" | "objects">): string {
  const things = [...new Set(reading.objects.map((o) => o.name))].slice(0, 25);
  const text = reading.lines.join("\n").slice(0, MOST_CHARS);
  return [
    "[A picture is attached. You cannot see it; Harness-Studio looked at it for you. The text may have small reading mistakes, and colours and layout are not described.]",
    text === "" ? "Text in the picture: none found." : "Text in the picture:\n" + text,
    ...(things.length > 0 ? ["Things in the picture: " + things.join(", ")] : []),
  ].join("\n");
}

export async function pictureWords(image: { mediaType: string; data64: string }, eyes: Pick<ReturnType<typeof mirageEyes>, "status" | "describeFile"> = mirageEyes()): Promise<string> {
  const status = await eyes.status();
  if (!status.ok) throw new Error("the harness's own eyes are not set up on this computer (" + (status.reason ?? "no local vision model") + ")");
  const file = path.join(os.tmpdir(), "harness-picture-" + crypto.randomUUID() + "." + (image.mediaType.split("/")[1] ?? "png").replace("jpeg", "jpg"));
  try {
    await fs.writeFile(file, Buffer.from(image.data64, "base64"));
    return readingAsText(await eyes.describeFile(file, ["text", "objects"]));
  } finally {
    await fs.rm(file, { force: true });
  }
}
