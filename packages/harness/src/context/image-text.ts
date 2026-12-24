/**
 * Pictures for a model that cannot see them: each image block is replaced by what the harness's own eyes read in it.
 *
 * Sent as it is, a picture makes a text-only model refuse the whole request, or it answers as if it had looked. The saved conversation
 * keeps the picture, so a model that can see gets the real one when it takes over.
 */
import crypto from "node:crypto";
import type { CanonicalMessage, ImageBlock } from "@harness-studio/shared";

/** The words for one picture; null leaves the picture in place (the receiver deals with it itself). */
export type DescribeImage = (image: { mediaType: ImageBlock["mediaType"]; data64: string }) => Promise<string | null>;

/** Each request sends the whole conversation again, and looking takes seconds: a picture is looked at once. */
const seen = new Map<string, Promise<string | null>>();
const MOST_KEPT = 200;

function look(image: ImageBlock, describe: DescribeImage): Promise<string | null> {
  const id = crypto.createHash("sha1").update(image.data64).digest("hex");
  let words = seen.get(id);
  if (words === undefined) {
    words = describe(image).then(
      (text) => { if (text === null) seen.delete(id); return text; },
      (e: unknown) => {
        // Not remembered: the reader may be back at the next request.
        seen.delete(id);
        return "[There is a picture here that you cannot see, and it could not be read: " + (e as Error).message.slice(0, 200) + ". Do not guess what it shows.]";
      },
    );
    seen.set(id, words);
    if (seen.size > MOST_KEPT) seen.delete(seen.keys().next().value!);
  }
  return words;
}

export function hasImages(messages: readonly CanonicalMessage[]): boolean {
  return messages.some((m) => m.blocks.some((b) => b.kind === "image" || (b.kind === "tool_result" && b.content.some((c) => c.kind === "image"))));
}

export async function imagesAsText(messages: CanonicalMessage[], describe: DescribeImage): Promise<CanonicalMessage[]> {
  if (!hasImages(messages)) return messages;
  const swap = async <T extends { kind: string }>(block: T): Promise<T | { kind: "text"; text: string }> => {
    if (block.kind !== "image") return block;
    const text = await look(block as unknown as ImageBlock, describe);
    return text === null ? block : { kind: "text", text };
  };
  const out: CanonicalMessage[] = [];
  for (const m of messages) {
    if (!hasImages([m])) { out.push(m); continue; }
    const blocks: CanonicalMessage["blocks"] = [];
    for (const b of m.blocks) {
      if (b.kind === "tool_result") blocks.push({ ...b, content: (await Promise.all(b.content.map(swap))) as typeof b.content });
      else blocks.push((await swap(b)) as typeof b);
    }
    out.push({ ...m, blocks });
  }
  return out;
}
