import { describe, expect, it } from "vitest";
import { readNdjsonStream, readSseStream } from "../src/sse.js";

const ENCODER = new TextEncoder();

function streamFromStrings(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of parts) controller.enqueue(ENCODER.encode(p));
      controller.close();
    },
  });
}

describe("readSseStream", () => {
  it("parses single-line data events", async () => {
    const out = await collect(readSseStream(streamFromStrings(['data: {"a":1}\n\n'])));
    expect(out).toEqual([{ event: undefined, data: '{"a":1}' }]);
  });

  it("skips keep-alive comments", async () => {
    const out = await collect(readSseStream(streamFromStrings([": ping\n\ndata: x\n\n"])));
    expect(out).toEqual([{ data: "x" }]);
  });

  it("handles CRLF framing", async () => {
    const out = await collect(readSseStream(streamFromStrings(["data: a\r\n\r\ndata: b\r\n\r\n"])));
    expect(out.map((c) => c.data)).toEqual(["a", "b"]);
  });

  it("joins multiline data fields with newlines", async () => {
    const out = await collect(readSseStream(streamFromStrings(["data: line1\ndata: line2\n\n"])));
    expect(out[0]?.data).toBe("line1\nline2");
  });

  it("reads the trailing block even without a final blank line", async () => {
    const out = await collect(readSseStream(streamFromStrings(["data: a\n\ndata: [DONE]\n"])));
    expect(out.map((c) => c.data)).toEqual(["a", "[DONE]"]);
  });

  it("captures the event field", async () => {
    const out = await collect(readSseStream(streamFromStrings(["event: done\ndata: z\n\n"])));
    expect(out[0]?.event).toBe("done");
  });

  it("handles chunks split across enqueue boundaries", async () => {
    const out = await collect(
      readSseStream(streamFromStrings(["data: he", "llo\n", "\ndata: w", "orld\n\n"])),
    );
    expect(out.map((c) => c.data)).toEqual(["hello", "world"]);
  });
});

describe("readNdjsonStream", () => {
  it("parses NDJSON lines", async () => {
    const out = await collect(
      readNdjsonStream(streamFromStrings(['{"a":1}\n{"b":2}\n', '{"c":3}\n'])),
    );
    expect(out).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });

  it("skips blank lines and parses a non-terminated tail", async () => {
    const out = await collect(readNdjsonStream(streamFromStrings(['{"a":1}\n\n', '{"b":2}'])));
    expect(out).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}
